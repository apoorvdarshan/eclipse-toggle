// Crawlers can run the site's JavaScript with fresh storage on every page.
// Cloudflare's verified bot flag is only available on some plans.
export function automated(request) {
  const agent = request.headers.get('user-agent') || '';
  return request.cf?.botManagement?.verifiedBot === true || !agent.trim()
    || /bot\b|spider|crawl|slurp|meta-(?:webindexer|externalagent|externalfetcher)|facebookexternalhit|googleother|google-inspectiontool|playstore-google|amazon-quick-on-behalf-of/i.test(agent)
    || /headlesschrome|lighthouse|pagespeed|siteownervisitorcheck|^(?:curl|wget|python-requests|go-http-client|node-fetch|undici)\b/i.test(agent);
}
