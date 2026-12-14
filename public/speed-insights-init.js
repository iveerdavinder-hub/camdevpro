// Vercel Speed Insights (non-Next.js integration via the core package).
// The library file is vendored at /vendor/speed-insights.js (copied from
// @vercel/speed-insights@2.1.1 dist/index.mjs) so it works with the static
// Express deployment as well as on Vercel.
import { injectSpeedInsights } from "/vendor/speed-insights.js";

if (!["localhost", "127.0.0.1", ""].includes(location.hostname)) {
  injectSpeedInsights();
}
