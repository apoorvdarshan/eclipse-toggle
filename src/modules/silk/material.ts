import * as THREE from 'three';
import { FOLD_FIELD, FOLD_UNIFORMS } from './glsl';

/**
 * The satin: a stock MeshPhysicalMaterial (GGX specular + clearcoat, LTC area lights, punctual lights, hemisphere sky)
 * with a few surgical shader patches:
 * - normals from the GPU drape texture (B-spline sampled → C2-smooth highlights), displacement from the same texture;
 *   specular anti-aliasing from the normal's screen derivatives;
 * - two specular lobes: a broad warm base (champagne at night → pearl by day) and a crisp clearcoat "core" evaluated
 *   on the drape normal — for the key softbox (LTC cost); the knob light gets it only by look.knobCoat (0: its small
 *   source would turn into a round hot spot), its base lobe being fold-aligned anisotropic instead;
 * - shadow margins from the occlusion pass thresholded per pixel (crisp, anti-aliased edges) and a softened terminator
 *   for the punctual lights (a very bright light grazing a steep fold must not alias);
 * - one ivory satin, lit two ways: the night lights (softboxes, moon, bead) only reflect — black silk with luminous
 *   bands — while the sun, the sky and the day softboxes also light it diffusely, so day arrives as light;
 * - a fold-aligned anisotropic GGX lobe for the celestial point light (its reflection streaks along the threads);
 * - a per-pixel day weight: the global time ramp plus a gentle share of the shared themeField (cached by the module);
 * - soft heightfield occlusion from the shade texture: shadows for the celestial light and the sun key, horizon
 *   visibility for the key softbox, warm-tinted AO for the sky light.
 */

export const NUM_RECTS = 3;

export function createSilkUniforms(drape: THREE.Texture, shade: THREE.Texture, theme: THREE.Texture) {
  return {
    silkDrape: { value: drape },
    silkDrapeSize: { value: new THREE.Vector2(1, 1) },
    silkShade: { value: shade },
    silkShadeSize: { value: new THREE.Vector2(1, 1) },
    silkTheme: { value: theme },
    silkBgRes: { value: new THREE.Vector2(1, 1) },
    uFold: { value: new THREE.Vector4() },
    uBreath: { value: new THREE.Vector4(0, 1, 1, 0) },
    uPlane: { value: new THREE.Vector4(1, 1, 0, 0) },
    silkSheenN: { value: new THREE.Vector3() },
    silkSheenD: { value: new THREE.Vector3() },
    /** Base specular tint, night (warm gold falloff) / day (pearl). */
    silkSpecN: { value: new THREE.Vector3(1, 1, 1) },
    silkSpecD: { value: new THREE.Vector3(1, 1, 1) },
    /** x: clearcoat (core lobe) night, y: day, z: core roughness night, w: day */
    silkCoat: { value: new THREE.Vector4(1, 1, 0.12, 0.14) },
    /** x: night roughness, y: day roughness, z: specular-AA gain, w: anisotropy */
    silkRough: { value: new THREE.Vector4(0.34, 0.4, 1.0, 0.4) },
    silkRectN: { value: Array.from({ length: NUM_RECTS }, () => new THREE.Vector3()) },
    silkRectD: { value: Array.from({ length: NUM_RECTS }, () => new THREE.Vector3()) },
    /** Day diffuse colour per softbox (night softboxes only reflect: black silk). */
    silkRectDiff: { value: Array.from({ length: NUM_RECTS }, () => new THREE.Vector3()) },
    /** x: celestial diffuse factor (0 moon/flash … 1 sun), y: sky weight (global lag), z: softbox-diffuse weight, w: celestial core-lobe weight */
    silkLightK: { value: new THREE.Vector4(0, 0, 0, 0) },
    silkLightK2: { value: new THREE.Vector4(0, 0.3, 0, 0) },
    /** x: night sky factor, y: point-light shadow strength, z: softbox occlusion strength, w: debug view */
    silkSky: { value: new THREE.Vector4(0, 1, 1, 0) },
    silkAOWarm: { value: new THREE.Vector3(0.84, 0.71, 0.58) },
    silkExposure: { value: new THREE.Vector2(1, 1) },
  };
}
export type SilkUniforms = ReturnType<typeof createSilkUniforms>;

const FRAG_DECL = /* glsl */ `
uniform sampler2D silkDrape;
uniform vec2 silkDrapeSize;
uniform sampler2D silkShade;
uniform vec2 silkShadeSize;
uniform sampler2D silkTheme;
uniform vec2 silkBgRes;
${FOLD_UNIFORMS}
uniform vec3 silkSheenN;
uniform vec3 silkSpecN;
uniform vec3 silkSpecD;
uniform vec4 silkCoat;
uniform vec3 silkSheenD;
uniform vec4 silkRough;
uniform vec3 silkRectN[ ${NUM_RECTS} ];
uniform vec3 silkRectD[ ${NUM_RECTS} ];
uniform vec3 silkRectDiff[ ${NUM_RECTS} ];
uniform vec4 silkLightK;
uniform vec4 silkLightK2; // x: global day weight, y: share of the spatial front in the per-pixel day weight
uniform vec4 silkSky;
uniform vec3 silkAOWarm;
uniform vec2 silkExposure;
varying vec2 vSilkUv;
${FOLD_FIELD}

// Cubic B-spline filtered fetch from 4 bilinear taps (C2-continuous → no texel facets in highlights).
vec4 silkBSpline(sampler2D tex, vec2 uv, vec2 size) {
  vec2 st = uv * size - 0.5;
  vec2 i = floor(st);
  vec2 f = st - i;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) * (1.0 / 6.0);
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) * (1.0 / 6.0);
  vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) * (1.0 / 6.0);
  vec2 w3 = f3 * (1.0 / 6.0);
  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 h0 = (i - 0.5 + w1 / g0) / size;
  vec2 h1 = (i + 1.5 + w3 / g1) / size;
  vec4 a = texture2D(tex, vec2(h0.x, h0.y));
  vec4 b = texture2D(tex, vec2(h1.x, h0.y));
  vec4 c = texture2D(tex, vec2(h0.x, h1.y));
  vec4 d = texture2D(tex, vec2(h1.x, h1.y));
  return g0.y * (g0.x * a + g1.x * b) + g1.y * (g0.x * c + g1.x * d);
}

float silkW;      // the shared light front at this pixel (themeField theme)
float silkD;      // per-pixel day weight (global time ramp + a share of the front)
vec3 silkRectDiffC = vec3(0.0); // diffuse colour of the softbox being evaluated
bool silkRectCoat = false;      // evaluate the crisp core lobe for this softbox (key only)
float silkPunctualCoat = 1.0;   // core-lobe weight for the punctual light being evaluated
bool silkAnisoOn = false;       // fold-aligned anisotropic lobe for the punctual light being evaluated (the celestial)
vec3 silkT = vec3(1.0, 0.0, 0.0); // fold tangent, view space
float silkPunctualDiff = 1.0;   // diffuse factor of the punctual light being evaluated
vec4 silkA;       // drape: h, dh/dx, dh/dy, F
vec4 silkOcc;     // occlusion: celestial point light, sky, key softbox, sun key
`;

const FRAG_PROLOGUE = /* glsl */ `
#include <color_fragment>
silkW = texture2D(silkTheme, gl_FragCoord.xy / silkBgRes).r;
silkA = silkBSpline(silkDrape, vSilkUv, silkDrapeSize);
silkOcc = silkBSpline(silkShade, vSilkUv, silkShadeSize);
// shadow margins → visibility, thresholded per pixel (anti-aliased at this resolution)
{
  vec3 silkM = silkOcc.rba;
  vec3 silkMw = max(fwidth(silkM) * 2.5, vec3(1.0)); // ≥ 2.5 px wide: stays smooth after the bg upsample
  silkM = clamp(0.5 + silkM / silkMw, 0.0, 1.0);
  silkOcc.rba = silkM;
}
silkD = mix(silkLightK2.x, silkW * silkW, silkLightK2.y);
`;

const FRAG_NORMAL = /* glsl */ `
normal = normalize(mat3(viewMatrix) * normalize(vec3(-silkA.y, -silkA.z, 1.0)));
`;

const FRAG_MATERIAL = /* glsl */ `
#include <lights_physical_fragment>
{
  vec3 silkNd = fwidth(normal);
  float silkGR = max(max(silkNd.x, silkNd.y), silkNd.z);
  material.roughness = min(1.0, max(mix(silkRough.x, silkRough.y, silkD), 0.045) + silkGR * silkRough.z);
  material.specularColor = min(pow2((material.ior - 1.0) / (material.ior + 1.0)) * mix(silkSpecN, silkSpecD, silkD), vec3(1.0)) * specularIntensityFactor;
  material.specularColorBlended = material.specularColor;
  #ifdef USE_SHEEN
    material.sheenColor = mix(silkSheenN, silkSheenD, silkD);
  #endif
  #ifdef USE_CLEARCOAT
    material.clearcoat = mix(silkCoat.x, silkCoat.y, silkD);
    material.clearcoatRoughness = min(1.0, mix(silkCoat.z, silkCoat.w, silkD) + silkGR * silkRough.z);
  #endif
  {
    vec2 silkTq = foldTangent(silkQ(vSilkUv));
    vec3 silkTv = mat3(viewMatrix) * vec3(silkTq, dot(silkTq, silkA.yz));
    silkT = normalize(silkTv - normal * dot(silkTv, normal));
  }
  #ifdef USE_ANISOTROPY
    material.anisotropy = silkRough.w;
    material.alphaT = mix(pow2(material.roughness), 1.0, pow2(material.anisotropy));
    material.anisotropyT = silkT;
    material.anisotropyB = cross(normal, silkT);
  #endif
}
`;

const FRAG_END = /* glsl */ `
irradiance *= silkD * silkLightK.y * mix(silkAOWarm, vec3(1.0), silkOcc.g);
#include <lights_fragment_end>
`;

const FRAG_OUT = /* glsl */ `
#include <opaque_fragment>
gl_FragColor.rgb *= mix(silkExposure.x, silkExposure.y, silkD);
if (silkSky.w > 0.5) {
  if (silkSky.w < 1.5) gl_FragColor.rgb = vec3(silkA.x * 4.0 + 0.5);
  else if (silkSky.w < 2.5) gl_FragColor.rgb = normalize(vec3(-silkA.y, -silkA.z, 1.0)) * 0.5 + 0.5;
  else if (silkSky.w < 3.5) gl_FragColor.rgb = silkOcc.rgb;
  else if (silkSky.w < 4.5) gl_FragColor.rgb = vec3(fract(silkA.w * 10.0), silkW, silkOcc.a);
  else if (silkSky.w < 5.5) gl_FragColor.rgb = vec3(silkD);
  else if (silkSky.w < 6.5) gl_FragColor.rgb = sqrt(reflectedLight.directDiffuse * 4.0);
  else if (silkSky.w < 7.5) gl_FragColor.rgb = sqrt(reflectedLight.indirectDiffuse * 4.0);
  else gl_FragColor.rgb = vec3(silkLightK.x, silkPunctualDiff, silkW);
  gl_FragColor.rgb *= gl_FragColor.rgb;
}
`;

function patchLightsBegin(): string {
  let s = THREE.ShaderChunk.lights_fragment_begin;
  const dirInfo = 'getDirectionalLightInfo( directionalLight, directLight );';
  if (!s.includes(dirInfo)) throw new Error('silk: unexpected directional light chunk');
  s = s.replace(dirInfo, `${dirInfo}\n\t\tdirectLight.color *= mix(1.0, silkOcc.a, silkSky.y) * smoothstep(0.0, 0.3, dot(geometryNormal, directLight.direction));\n\t\tsilkPunctualDiff = 1.0;\n\t\tsilkPunctualCoat = 1.0;\n\t\tsilkAnisoOn = false;`);
  // punctual lights that are off (the sun key at night, the knob light by day) cost nothing
  const reDirect = 'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';
  if (!s.includes(reDirect)) throw new Error('silk: unexpected RE_Direct call');
  s = s.split(reDirect).join(`if ( directLight.color.r + directLight.color.g + directLight.color.b > 1e-5 ) ${reDirect}`);
  const point = 'getPointLightInfo( pointLight, geometryPosition, directLight );';
  const rect = 'rectAreaLight = rectAreaLights[ i ];';
  const rectCall = 'RE_Direct_RectArea( rectAreaLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );';
  if (!s.includes(rectCall)) throw new Error('silk: unexpected rect-area call');
  // softboxes that are off at this pixel (night top light, unlit day side…) cost nothing
  s = s.replace(rectCall, `if ( rectAreaLight.color.r + rectAreaLight.color.g + rectAreaLight.color.b > 1e-4 ) ${rectCall}`);
  if (!s.includes(point) || !s.includes(rect)) throw new Error('silk: unexpected lights_fragment_begin chunk');
  s = s.replace(point, `${point}\n\t\tdirectLight.color *= mix(1.0, silkOcc.r, silkSky.y) * smoothstep(0.0, 0.3, dot(geometryNormal, directLight.direction));\n\t\tsilkPunctualDiff = silkLightK.x;\n\t\tsilkPunctualCoat = silkLightK.w;\n\t\tsilkAnisoOn = true;`);
  s = s.replace(rect, `${rect}\n\t\trectAreaLight.color = mix( silkRectN[ i ], silkRectD[ i ], silkD ) * silkRectOcc[ i ];\n\t\tsilkRectDiffC = silkRectDiff[ i ] * ( silkD * silkLightK.z * silkRectOcc[ i ] );\n\t\tsilkRectCoat = UNROLLED_LOOP_INDEX == 0;`);
  const pre = /* glsl */ `
float silkRectOcc[ ${NUM_RECTS} ];
silkRectOcc[ 0 ] = mix(1.0, silkOcc.b, silkSky.z);
silkRectOcc[ 1 ] = mix(1.0, silkOcc.g, 0.8 * silkSky.z);
silkRectOcc[ 2 ] = mix(1.0, silkOcc.g, 0.6 * silkSky.z);
`;
  return pre + s;
}

/** Fold-aligned anisotropic GGX (three's Filament formulation) for the celestial light: satin stretches a small
 * light's reflection into a streak along the threads. */
const SILK_ANISO_BRDF = /* glsl */ `
vec3 silkBRDF_Aniso( const in vec3 lightDir, const in vec3 viewDir, const in vec3 normal, const in PhysicalMaterial material ) {
  vec3 f0 = material.specularColorBlended;
  float f90 = material.specularF90;
  float alphaB = pow2( max( material.roughness, 0.045 ) );
  float alphaT = mix( alphaB, 1.0, pow2( silkRough.w ) );
  vec3 halfDir = normalize( lightDir + viewDir );
  float dotNL = saturate( dot( normal, lightDir ) );
  float dotNV = saturate( dot( normal, viewDir ) );
  float dotNH = saturate( dot( normal, halfDir ) );
  float dotVH = saturate( dot( viewDir, halfDir ) );
  vec3 F = F_Schlick( f0, f90, dotVH );
  vec3 T = silkT;
  vec3 B = cross( normal, T );
  float gv = dotNL * length( vec3( alphaT * dot( T, viewDir ), alphaB * dot( B, viewDir ), dotNV ) );
  float gl = dotNV * length( vec3( alphaT * dot( T, lightDir ), alphaB * dot( B, lightDir ), dotNL ) );
  float V = 0.5 / max( gv + gl, EPSILON );
  float a2 = alphaT * alphaB;
  highp vec3 v = vec3( alphaB * dot( T, halfDir ), alphaT * dot( B, halfDir ), a2 * dotNH );
  highp float v2 = dot( v, v );
  float w2 = a2 / v2;
  float D = RECIPROCAL_PI * a2 * pow2( w2 );
  return F * ( V * D );
}
`;

function patchPhysicalPars(): string {
  let s = THREE.ShaderChunk.lights_physical_pars_fragment;
  const rectDiffuse = 'reflectedLight.directDiffuse += lightColor * material.diffuseContribution * LTC_Evaluate( normal, viewDir, position, mat3( 1.0 ), rectCoords );';
  const punctualDiffuse = 'reflectedLight.directDiffuse += irradiance * diffuseBRDF * ( 1.0 - F );';
  if (!s.includes(rectDiffuse) || !s.includes(punctualDiffuse)) throw new Error('silk: unexpected lights_physical_pars_fragment chunk');
  // Diffuse from a distant strip: form factor ≈ (area · cosθ_light / d²) · cosθ_surface / π (the LTC integral would
  // cost as much as the reflection itself; the strips are far and narrow, so the point approximation is exact enough).
  s = s.replace(
    rectDiffuse,
    `if ( silkRectDiffC.r + silkRectDiffC.g + silkRectDiffC.b > 0.0 ) {
			vec3 silkToL = lightPos - position;
			float silkD2 = dot( silkToL, silkToL );
			vec3 silkLd = silkToL * inversesqrt( silkD2 );
			vec3 silkLn = normalize( cross( halfWidth, halfHeight ) );
			float silkFF = 4.0 * length( cross( halfWidth, halfHeight ) ) * abs( dot( silkLn, silkLd ) ) / silkD2 * saturate( dot( normal, silkLd ) ) * RECIPROCAL_PI;
			reflectedLight.directDiffuse += silkRectDiffC * material.diffuseContribution * silkFF;
		}`,
  );
  // (three's build collapses blank lines in chunks: match whitespace loosely)
  const coatOpen = /#ifdef USE_CLEARCOAT\s*vec3 Ncc = geometryClearcoatNormal;/;
  const coatClose = /(clearcoatSpecularDirect \+= lightColor \* fresnelClearcoat \* LTC_Evaluate\( Ncc, viewDir, position, mInvClearcoat, rectCoords \);)\s*#endif/;
  if (!coatOpen.test(s) || !coatClose.test(s)) throw new Error('silk: unexpected rect-area clearcoat block');
  s = s.replace(coatOpen, '#ifdef USE_CLEARCOAT\n\t\tif ( silkRectCoat ) {\n\t\t\tvec3 Ncc = geometryClearcoatNormal;');
  s = s.replace(coatClose, '$1\n\t\t}\n\t\t#endif');
  s = s.replace(punctualDiffuse, 'reflectedLight.directDiffuse += irradiance * diffuseBRDF * ( 1.0 - F ) * silkPunctualDiff;');
  const directFn = 'void RE_Direct_Physical(';
  const punctualSpec = 'vec3 specularBRDF = BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material );';
  if (!s.includes(directFn) || !s.includes(punctualSpec)) throw new Error('silk: unexpected RE_Direct_Physical');
  s = s.replace(directFn, `${SILK_ANISO_BRDF}\n${directFn}`);
  s = s.replace(punctualSpec, 'vec3 specularBRDF = silkAnisoOn ? silkBRDF_Aniso( directLight.direction, geometryViewDir, geometryNormal, material ) : BRDF_GGX( directLight.direction, geometryViewDir, geometryNormal, material );');
  const ccPunctual = 'clearcoatSpecularDirect += ccIrradiance * BRDF_GGX_Clearcoat( directLight.direction, geometryViewDir, geometryClearcoatNormal, material );';
  if (!s.includes(ccPunctual)) throw new Error('silk: unexpected punctual clearcoat line');
  s = s.replace(ccPunctual, 'clearcoatSpecularDirect += ccIrradiance * BRDF_GGX_Clearcoat( directLight.direction, geometryViewDir, geometryClearcoatNormal, material ) * silkPunctualCoat;');
  if (!s.includes('* silkPunctualDiff;')) throw new Error('silk: punctual diffuse patch failed');
  return s;
}

function replaceOnce(src: string, find: string, repl: string): string {
  if (!src.includes(find)) throw new Error(`silk: shader patch target not found: ${find}`);
  return src.replace(find, repl);
}

export interface SilkFeatures {
  /** Second, crisp specular lobe (the luminous cores of the bands). */
  coat: boolean;
  /** Charlie sheen (grazing velvet glow) — off by default: barely visible on satin, costly. */
  sheen: boolean;
  /** Fold-aligned anisotropic GGX for the celestial light — off by default (costly). */
  aniso: boolean;
}

export function createSilkMaterial(u: SilkUniforms, drape: THREE.Texture, feat: SilkFeatures): THREE.MeshPhysicalMaterial {
  const material = new THREE.MeshPhysicalMaterial({
    name: 'silk.satin',
    color: 0xffffff,
    roughness: 0.38,
    metalness: 0,
    ior: 1.75,
    specularIntensity: 1,
    specularColor: 0xffffff,
    sheen: feat.sheen ? 1 : 0,
    sheenRoughness: 0.85,
    sheenColor: 0x333333,
    anisotropy: feat.aniso ? 0.4 : 0,
    clearcoat: feat.coat ? 1 : 0,
    clearcoatRoughness: 0.12,
    displacementMap: drape,
    displacementScale: 1,
    displacementBias: 0,
  });
  const lightsBegin = patchLightsBegin();
  const physicalPars = patchPhysicalPars();
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, u);
    let v = shader.vertexShader;
    v = replaceOnce(v, '#include <uv_pars_vertex>', '#include <uv_pars_vertex>\nvarying vec2 vSilkUv;');
    v = replaceOnce(v, '#include <uv_vertex>', '#include <uv_vertex>\nvSilkUv = uv;');
    shader.vertexShader = v;
    let f = shader.fragmentShader;
    f = replaceOnce(f, '#include <common>', `#include <common>\n${FRAG_DECL}`);
    f = replaceOnce(f, '#include <color_fragment>', FRAG_PROLOGUE);
    f = replaceOnce(f, '#include <normal_fragment_maps>', FRAG_NORMAL);
    f = replaceOnce(f, '#include <clearcoat_normal_fragment_begin>', '#ifdef USE_CLEARCOAT\n\tvec3 clearcoatNormal = normal;\n#endif');
    f = replaceOnce(f, '#include <lights_physical_fragment>', FRAG_MATERIAL);
    f = replaceOnce(f, '#include <lights_physical_pars_fragment>', physicalPars);
    f = replaceOnce(f, '#include <lights_fragment_begin>', lightsBegin);
    f = replaceOnce(f, '#include <lights_fragment_end>', FRAG_END);
    f = replaceOnce(f, '#include <opaque_fragment>', FRAG_OUT);
    shader.fragmentShader = f;
  };
  material.customProgramCacheKey = () => `silk.satin.v1.${+feat.coat}${+feat.sheen}${+feat.aniso}`;
  return material;
}