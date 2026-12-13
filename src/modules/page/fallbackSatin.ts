/**
 * Satin backdrop for the no-WebGL fallback: one static SVG per theme (rasterised once by the browser as a CSS
 * background), echoing the reference composition — a lit fold face lower-left, a crease top-left, a dark valley above
 * the toggle and a bright crest sweeping up to the right — plus woven fibres from a tiny stitched turbulence tile.
 */
interface SatinPalette {
  base: string;
  mid: string;
  midOpacity: number;
  faceHi: string;
  faceLo: string;
  tlHi: string;
  tlLo: string;
  band: string;
  bandOpacity: number;
  crestBand: string;
  crestBandOpacity: number;
  valley: string;
  valleyOpacity: number;
  shadow: string;
  shadowOpacity: number;
  crest: string;
  crestOpacity: number;
  glow: string;
  glowOpacity: number;
  fibre: number;
  vignette: string;
  vignetteOpacity: number;
}

const DARK: SatinPalette = {
  base: '#070608',
  mid: '#3a3027',
  midOpacity: 0.7,
  faceHi: '#6e5d49',
  faceLo: '#15110e',
  tlHi: '#5f4f3e',
  tlLo: '#1a1511',
  band: '#4a3d30',
  bandOpacity: 0.85,
  crestBand: '#5a4a38',
  crestBandOpacity: 0.75,
  valley: '#020102',
  valleyOpacity: 0.85,
  shadow: '#050404',
  shadowOpacity: 0.9,
  crest: '#f3e2c2',
  crestOpacity: 0.95,
  glow: '#d9bf94',
  glowOpacity: 0.32,
  fibre: 0.2,
  vignette: '#000000',
  vignetteOpacity: 0.5,
};

const LIGHT: SatinPalette = {
  base: '#e4dcd1',
  mid: '#f2ede5',
  midOpacity: 0.8,
  faceHi: '#fbf8f3',
  faceLo: '#d6ccbf',
  tlHi: '#f7f2ea',
  tlLo: '#ddd4c8',
  band: '#fdfbf7',
  bandOpacity: 0.9,
  crestBand: '#ffffff',
  crestBandOpacity: 0.8,
  valley: '#c3b8a9',
  valleyOpacity: 0.75,
  shadow: '#cfc4b6',
  shadowOpacity: 0.8,
  crest: '#ffffff',
  crestOpacity: 1,
  glow: '#ffffff',
  glowOpacity: 0.55,
  fibre: 0.14,
  vignette: '#a89c8c',
  vignetteOpacity: 0.32,
};

function satinSVG(c: SatinPalette): string {
  // Crest strokes fade in/out along their length (gradients in user space) so no line starts or ends abruptly.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" width="1600" height="900" preserveAspectRatio="xMidYMid slice">
<defs>
<filter id="b90" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="90"/></filter>
<filter id="b46" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="46"/></filter>
<filter id="b16" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="16"/></filter>
<filter id="b5" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="5"/></filter>
<filter id="b1" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="1.1"/></filter>
<linearGradient id="gBL" x1="0" y1="380" x2="700" y2="900" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.faceHi}"/><stop offset="1" stop-color="${c.faceLo}"/></linearGradient>
<linearGradient id="gTL" x1="0" y1="330" x2="260" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.tlLo}"/><stop offset="1" stop-color="${c.tlHi}"/></linearGradient>
<linearGradient id="sA" x1="150" y1="0" x2="560" y2="250" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.crest}" stop-opacity="0.35"/><stop offset="0.3" stop-color="${c.crest}"/><stop offset="0.7" stop-color="${c.crest}" stop-opacity="0.8"/><stop offset="1" stop-color="${c.crest}" stop-opacity="0"/></linearGradient>
<linearGradient id="sB" x1="480" y1="250" x2="1600" y2="40" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.crest}" stop-opacity="0"/><stop offset="0.35" stop-color="${c.crest}" stop-opacity="0.75"/><stop offset="1" stop-color="${c.crest}" stop-opacity="0.45"/></linearGradient>
<linearGradient id="sD" x1="640" y1="760" x2="1600" y2="290" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.crest}" stop-opacity="0"/><stop offset="0.3" stop-color="${c.crest}" stop-opacity="0.9"/><stop offset="0.75" stop-color="${c.crest}"/><stop offset="1" stop-color="${c.crest}" stop-opacity="0.7"/></linearGradient>
<linearGradient id="sE" x1="0" y1="560" x2="560" y2="900" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.crest}" stop-opacity="0.5"/><stop offset="1" stop-color="${c.crest}" stop-opacity="0"/></linearGradient>
<filter id="ft" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
<feTurbulence type="fractalNoise" baseFrequency="0.0036 0.9" numOctaves="2" seed="11" stitchTiles="stitch"/>
<feColorMatrix type="matrix" values="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1"/>
<feComponentTransfer><feFuncR type="linear" slope="1.7" intercept="-0.35"/><feFuncG type="linear" slope="1.7" intercept="-0.35"/><feFuncB type="linear" slope="1.7" intercept="-0.35"/></feComponentTransfer>
</filter>
<pattern id="fib" width="720" height="180" patternUnits="userSpaceOnUse" patternTransform="rotate(-21)"><rect width="720" height="180" filter="url(#ft)"/></pattern>
<radialGradient id="vig" cx="50%" cy="48%" r="72%"><stop offset="0.5" stop-color="${c.vignette}" stop-opacity="0"/><stop offset="1" stop-color="${c.vignette}" stop-opacity="${c.vignetteOpacity}"/></radialGradient>
</defs>
<rect width="1600" height="900" fill="${c.base}"/>
<g filter="url(#b90)">
<path d="M-80,600 C300,560 700,500 1000,420 C1250,350 1450,270 1680,210 L1680,350 C1420,440 1120,540 820,610 C520,680 220,740 -80,770 Z" fill="${c.mid}" opacity="${c.midOpacity}"/>
<path d="M-80,300 C180,330 430,460 620,650 L780,1000 L-80,1000 Z" fill="url(#gBL)"/>
<path d="M-80,-80 L170,-80 C250,80 360,180 520,236 L-80,440 Z" fill="url(#gTL)"/>
<path d="M540,262 C820,226 1120,120 1680,40 L1680,200 C1260,224 930,302 600,340 Z" fill="${c.band}" opacity="${c.bandOpacity}"/>
</g>
<g filter="url(#b46)">
<path d="M640,700 C930,610 1230,430 1680,262 L1680,360 C1270,510 980,660 720,780 Z" fill="${c.crestBand}" opacity="${c.crestBandOpacity}"/>
<path d="M500,232 C780,194 1100,90 1680,16 L1680,-100 L240,-100 Z" fill="${c.valley}" opacity="${c.valleyOpacity}"/>
<path d="M800,790 C1020,670 1280,490 1680,338 L1680,1000 L700,1000 Z" fill="${c.shadow}" opacity="${c.shadowOpacity}"/>
</g>
<g filter="url(#b16)" fill="none" stroke-linecap="round" opacity="${c.glowOpacity}">
<path d="M150,-20 C240,92 350,182 540,242" stroke="url(#sA)" stroke-width="26"/>
<path d="M500,246 C800,206 1110,104 1640,32" stroke="url(#sB)" stroke-width="44"/>
<path d="M660,750 C960,636 1250,446 1640,288" stroke="url(#sD)" stroke-width="30"/>
<path d="M-40,556 C200,590 420,690 560,900" stroke="url(#sE)" stroke-width="54"/>
</g>
<g filter="url(#b5)" fill="none" stroke-linecap="round" opacity="${c.crestOpacity * 0.6}">
<path d="M150,-20 C240,92 350,182 540,242" stroke="url(#sA)" stroke-width="7"/>
<path d="M660,750 C960,636 1250,446 1640,288" stroke="url(#sD)" stroke-width="8"/>
</g>
<g filter="url(#b1)" fill="none" stroke-linecap="round" opacity="${c.crestOpacity}">
<path d="M150,-20 C240,92 350,182 540,242" stroke="url(#sA)" stroke-width="1.8"/>
<path d="M500,246 C800,206 1110,104 1640,32" stroke="url(#sB)" stroke-width="1.1" opacity="0.6"/>
<path d="M660,750 C960,636 1250,446 1640,288" stroke="url(#sD)" stroke-width="2"/>
</g>
<rect width="1600" height="900" fill="url(#fib)" opacity="${c.fibre}" style="mix-blend-mode:overlay"/>
<rect width="1600" height="900" fill="url(#vig)"/>
</svg>`;
}

const cache = new Map<string, string>();

/** CSS url() value for the satin of a theme. */
export function satinUrl(theme: 'dark' | 'light'): string {
  let v = cache.get(theme);
  if (!v) {
    v = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(satinSVG(theme === 'dark' ? DARK : LIGHT))}")`;
    cache.set(theme, v);
  }
  return v;
}
