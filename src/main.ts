import { Actor, log } from 'apify';
import { chromium } from 'playwright';
import type { Page } from 'playwright';
import type {
  ActorInput,
  PerformanceResult,
  MetricResult,
  Recommendation,
  LighthouseAuditDetail,
} from './types.js';

// ─── Input Defaults ──────────────────────────────────────────────────────────

const INPUT_DEFAULTS: ActorInput = {
  urls: [{ url: 'https://crawlee.dev', label: 'crawlee' }],
  device: 'mobile',
  maxConcurrency: 3,
  requestTimeout: 60000,
};

// ─── Format helpers ───────────────────────────────────────────────────────────

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// ─── CWV Rating Helpers ──────────────────────────────────────────────────────

function rateLcp(ms: number): MetricResult {
  const rating = ms < 2500 ? 'good' : ms < 4000 ? 'needs-improvement' : 'poor';
  return { value: Math.round(ms), rating, unit: 'ms' };
}

function rateFcp(ms: number): MetricResult {
  const rating = ms < 1800 ? 'good' : ms < 3000 ? 'needs-improvement' : 'poor';
  return { value: Math.round(ms), rating, unit: 'ms' };
}

function rateCls(score: number): MetricResult {
  const rounded = Math.round(score * 1000) / 1000;
  const rating = rounded < 0.1 ? 'good' : rounded < 0.25 ? 'needs-improvement' : 'poor';
  return { value: rounded, rating, unit: '' };
}

function rateTtfb(ms: number): MetricResult {
  const rating = ms < 800 ? 'good' : ms < 1800 ? 'needs-improvement' : 'poor';
  return { value: Math.round(ms), rating, unit: 'ms' };
}

function rateTbt(ms: number): MetricResult {
  const rating = ms < 200 ? 'good' : ms < 600 ? 'needs-improvement' : 'poor';
  return { value: Math.round(ms), rating, unit: 'ms' };
}

function rateSi(ms: number): MetricResult {
  const rating = ms < 3400 ? 'good' : ms < 5800 ? 'needs-improvement' : 'poor';
  return { value: Math.round(ms), rating, unit: 'ms' };
}

function stripMarkdownLinks(text: string): string {
  return text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

// ─── Extract Lighthouse Audit Details ─────────────────────────────────────────

function extractAuditDetails(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lhr: any,
  categoryId: string,
): LighthouseAuditDetail[] {
  const details: LighthouseAuditDetail[] = [];
  const category = lhr.categories?.[categoryId];
  if (!category?.auditRefs) return details;

  for (const ref of category.auditRefs) {
    const audit = lhr.audits?.[ref.id];
    if (!audit) continue;
    if (audit.score === 1) continue;
    if (audit.scoreDisplayMode === 'informative' || audit.scoreDisplayMode === 'manual') continue;

    details.push({
      id: audit.id,
      title: audit.title,
      description: stripMarkdownLinks(audit.description || ''),
      score: audit.score,
      displayValue: audit.displayValue || undefined,
    });
  }

  return details.slice(0, 20);
}

// ─── PWA Check (Manual — Lighthouse 12 removed PWA category) ─────────────────

interface PwaCheckResult {
  score: number;
  details: LighthouseAuditDetail[];
  hasServiceWorker: boolean;
  hasManifest: boolean;
  isHttps: boolean;
  manifestDetails: {
    hasName: boolean;
    hasIcons: boolean;
    hasStartUrl: boolean;
    hasDisplay: boolean;
    hasThemeColor: boolean;
    hasBackgroundColor: boolean;
  } | null;
}

async function checkPwa(page: Page, url: string): Promise<PwaCheckResult> {
  const checks: LighthouseAuditDetail[] = [];
  let passed = 0;
  const totalChecks = 6;

  // Check HTTPS
  const isHttps = url.startsWith('https://');
  if (isHttps) passed++;
  else {
    checks.push({
      id: 'is-https',
      title: 'Uses HTTPS',
      description: 'PWAs must be served over HTTPS for security and to enable service workers.',
      score: 0,
    });
  }

  // Check for service worker
  const hasServiceWorker = await page.evaluate(() => {
    return 'serviceWorker' in navigator;
  }).catch(() => false);

  const swRegistered = await page.evaluate(async () => {
    try {
      if (!('serviceWorker' in navigator)) return false;
      const registrations = await navigator.serviceWorker.getRegistrations();
      return registrations.length > 0;
    } catch { return false; }
  }).catch(() => false);

  if (swRegistered) passed++;
  else {
    checks.push({
      id: 'service-worker',
      title: 'Registers a service worker',
      description: 'A service worker enables offline functionality, push notifications, and background sync.',
      score: 0,
    });
  }

  // Check for web app manifest
  const manifestData = await page.evaluate(async () => {
    const link = document.querySelector('link[rel="manifest"]');
    if (!link) return null;
    const href = link.getAttribute('href');
    if (!href) return null;
    try {
      const resp = await fetch(new URL(href, window.location.href).toString());
      if (!resp.ok) return null;
      const manifest = await resp.json();
      return {
        hasName: !!(manifest.name || manifest.short_name),
        hasIcons: Array.isArray(manifest.icons) && manifest.icons.length > 0,
        hasStartUrl: !!manifest.start_url,
        hasDisplay: !!manifest.display,
        hasThemeColor: !!manifest.theme_color,
        hasBackgroundColor: !!manifest.background_color,
      };
    } catch { return null; }
  }).catch(() => null);

  const hasManifest = manifestData !== null;
  if (hasManifest) passed++;
  else {
    checks.push({
      id: 'installable-manifest',
      title: 'Web app manifest meets installability requirements',
      description: 'A web app manifest with name, icons, start_url, and display is required for PWA installability.',
      score: 0,
    });
  }

  // Check manifest has icons (for installability)
  if (manifestData) {
    if (manifestData.hasIcons) passed++;
    else {
      checks.push({
        id: 'manifest-icons',
        title: 'Manifest has icons',
        description: 'The web app manifest should include icons for the home screen and splash screen.',
        score: 0,
      });
    }

    if (manifestData.hasThemeColor) passed++;
    else {
      checks.push({
        id: 'themed-omnibox',
        title: 'Sets a theme color for the address bar',
        description: 'The manifest or meta tag should set a theme_color for a branded browser experience.',
        score: 0,
      });
    }

    if (manifestData.hasDisplay && manifestData.hasName && manifestData.hasStartUrl) passed++;
    else {
      checks.push({
        id: 'manifest-completeness',
        title: 'Manifest has required PWA fields',
        description: 'The manifest should include name/short_name, start_url, and display mode for full PWA support.',
        score: 0,
      });
    }
  } else {
    // If no manifest, mark remaining checks as failed
    checks.push({
      id: 'manifest-icons',
      title: 'Manifest has icons',
      description: 'No web app manifest found. Icons cannot be verified.',
      score: 0,
    });
    checks.push({
      id: 'themed-omnibox',
      title: 'Sets a theme color for the address bar',
      description: 'No web app manifest found. Theme color cannot be verified.',
      score: 0,
    });
    checks.push({
      id: 'manifest-completeness',
      title: 'Manifest has required PWA fields',
      description: 'No web app manifest found.',
      score: 0,
    });
  }

  const score = Math.round((passed / totalChecks) * 100);

  return {
    score,
    details: checks,
    hasServiceWorker: swRegistered,
    hasManifest,
    isHttps,
    manifestDetails: manifestData,
  };
}

// ─── Build Recommendations ────────────────────────────────────────────────────

function buildRecommendations(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lhr: any,
  cwv: PerformanceResult['coreWebVitals'],
  seo: PerformanceResult['seo'],
  a11y: PerformanceResult['accessibility'],
  pwa: PwaCheckResult,
): Recommendation[] {
  const recs: Recommendation[] = [];

  // Performance recommendations from CWV
  if (cwv.lcp.rating !== 'good') {
    recs.push({
      priority: cwv.lcp.rating === 'poor' ? 'high' : 'medium',
      category: 'performance',
      title: 'Optimize Largest Contentful Paint (LCP)',
      description: `LCP is ${cwv.lcp.value}ms — ${cwv.lcp.rating === 'poor' ? 'well above' : 'above'} the 2.5s threshold. Preload the hero image or largest visible element, use a CDN, and eliminate render-blocking resources.`,
    });
  }

  if (cwv.fcp.rating !== 'good') {
    recs.push({
      priority: cwv.fcp.rating === 'poor' ? 'high' : 'medium',
      category: 'performance',
      title: 'Improve First Contentful Paint (FCP)',
      description: `FCP is ${cwv.fcp.value}ms — target is under 1.8s. Inline critical CSS, defer non-critical scripts, and ensure the server responds quickly.`,
    });
  }

  if (cwv.cls.rating !== 'good') {
    recs.push({
      priority: cwv.cls.rating === 'poor' ? 'high' : 'medium',
      category: 'performance',
      title: 'Fix Cumulative Layout Shift (CLS)',
      description: `CLS score is ${cwv.cls.value} — target is under 0.1. Add explicit width/height to images and video embeds.`,
    });
  }

  if (cwv.ttfb.rating !== 'good') {
    recs.push({
      priority: cwv.ttfb.rating === 'poor' ? 'high' : 'medium',
      category: 'performance',
      title: 'Reduce Time to First Byte (TTFB)',
      description: `TTFB is ${cwv.ttfb.value}ms — target is under 800ms. Consider caching, a CDN, or server-side optimizations.`,
    });
  }

  if (cwv.tbt.rating !== 'good') {
    recs.push({
      priority: cwv.tbt.rating === 'poor' ? 'high' : 'medium',
      category: 'performance',
      title: 'Reduce Total Blocking Time (TBT)',
      description: `TBT is ${cwv.tbt.value}ms — target is under 200ms. Break up long tasks, defer non-critical JavaScript.`,
    });
  }

  // Lighthouse-specific performance audit recommendations
  const perfAudits = ['render-blocking-resources', 'unused-javascript', 'unused-css-rules',
    'unminified-javascript', 'unminified-css', 'efficient-animated-content',
    'uses-responsive-images', 'uses-optimized-images', 'uses-webp-images',
    'uses-text-compression', 'uses-rel-preconnect', 'server-response-time'];

  for (const auditId of perfAudits) {
    const audit = lhr.audits?.[auditId];
    if (!audit || audit.score === null || audit.score >= 0.9) continue;
    recs.push({
      priority: audit.score < 0.5 ? 'high' : 'medium',
      category: 'performance',
      title: audit.title,
      description: `${stripMarkdownLinks(audit.description || '')}${audit.displayValue ? ` (${audit.displayValue})` : ''}`,
    });
  }

  // SEO recommendations
  if (!seo.hasTitle) {
    recs.push({ priority: 'high', category: 'seo', title: 'Add a Page Title', description: 'No <title> tag found. Every page must have a descriptive title (10-70 characters).' });
  } else if (seo.titleLength < 10 || seo.titleLength > 70) {
    recs.push({ priority: 'medium', category: 'seo', title: 'Fix Title Length', description: `Title is ${seo.titleLength} characters. Optimal range is 10-70.` });
  }

  if (!seo.hasMetaDescription) {
    recs.push({ priority: 'high', category: 'seo', title: 'Add a Meta Description', description: 'No meta description found. Add a compelling description (50-160 characters).' });
  }

  if (!seo.hasViewportMeta) {
    recs.push({ priority: 'high', category: 'seo', title: 'Add Viewport Meta Tag', description: 'Missing <meta name="viewport"> tag. Required for mobile-friendly pages.' });
  }

  if (!seo.hasH1) {
    recs.push({ priority: 'high', category: 'seo', title: 'Add an H1 Heading', description: 'No H1 heading found. Every page should have exactly one H1.' });
  }

  // Lighthouse SEO audit recommendations
  const seoAudits = ['meta-description', 'link-text', 'crawlable-anchors',
    'is-crawlable', 'robots-txt', 'hreflang', 'canonical', 'structured-data'];
  for (const auditId of seoAudits) {
    const audit = lhr.audits?.[auditId];
    if (!audit || audit.score === null || audit.score >= 0.9) continue;
    recs.push({
      priority: audit.score === 0 ? 'high' : 'medium',
      category: 'seo',
      title: audit.title,
      description: stripMarkdownLinks(audit.description || ''),
    });
  }

  // Accessibility recommendations
  if (a11y.imagesWithoutAlt > 0) {
    recs.push({ priority: a11y.imagesWithoutAlt >= 5 ? 'high' : 'medium', category: 'accessibility', title: 'Add Alt Text to Images', description: `${a11y.imagesWithoutAlt} image(s) missing alt attributes.` });
  }
  if (a11y.linksWithoutText > 0) {
    recs.push({ priority: 'high', category: 'accessibility', title: 'Fix Empty Links', description: `${a11y.linksWithoutText} link(s) with no visible text or aria-label.` });
  }
  if (a11y.inputsWithoutLabel > 0) {
    recs.push({ priority: 'high', category: 'accessibility', title: 'Label All Form Inputs', description: `${a11y.inputsWithoutLabel} form input(s) without an associated label.` });
  }
  if (a11y.contrastIssues > 0) {
    recs.push({ priority: 'medium', category: 'accessibility', title: 'Fix Low Contrast Text', description: `${a11y.contrastIssues} element(s) with insufficient color contrast.` });
  }

  // Best Practices recommendations from Lighthouse
  const bpAudits = ['is-on-https', 'no-vulnerable-libraries', 'deprecations',
    'errors-in-console', 'image-aspect-ratio', 'image-size-responsive',
    'doctype', 'charset', 'csp-xss'];
  for (const auditId of bpAudits) {
    const audit = lhr.audits?.[auditId];
    if (!audit || audit.score === null || audit.score >= 0.9) continue;
    recs.push({
      priority: audit.score === 0 ? 'high' : 'medium',
      category: 'best-practices',
      title: audit.title,
      description: stripMarkdownLinks(audit.description || ''),
    });
  }

  // PWA recommendations from manual checks
  for (const detail of pwa.details) {
    recs.push({
      priority: 'low',
      category: 'pwa',
      title: detail.title,
      description: detail.description,
    });
  }

  // Sort: high -> medium -> low
  const priorityOrder = { high: 0, medium: 1, low: 2 };
  recs.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority]);

  return recs;
}

// ─── Extract data from Lighthouse ────────────────────────────────────────────

interface SeoData {
  hasTitle: boolean;
  title: string | null;
  titleLength: number;
  hasMetaDescription: boolean;
  metaDescription: string | null;
  metaDescriptionLength: number;
  hasViewportMeta: boolean;
  hasCanonical: boolean;
  hasH1: boolean;
  h1Count: number;
}

interface A11yData {
  imagesWithoutAlt: number;
  linksWithoutText: number;
  inputsWithoutLabel: number;
  contrastIssues: number;
}

function extractSeoFromLighthouse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lhr: any,
): SeoData {
  const audits = lhr.audits || {};
  return {
    hasTitle: audits['document-title']?.score === 1,
    title: null,
    titleLength: 0,
    hasMetaDescription: audits['meta-description']?.score === 1,
    metaDescription: null,
    metaDescriptionLength: 0,
    hasViewportMeta: audits['viewport']?.score === 1,
    hasCanonical: audits['canonical']?.score === 1,
    hasH1: true,
    h1Count: 1,
  };
}

function extractA11yFromLighthouse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lhr: any,
): A11yData {
  const audits = lhr.audits || {};
  const countItems = (audit: { details?: { items?: unknown[] } } | undefined): number => {
    if (!audit || audit.details?.items == null) return 0;
    return audit.details.items.length;
  };
  return {
    imagesWithoutAlt: audits['image-alt']?.score === 1 ? 0 : countItems(audits['image-alt']),
    linksWithoutText: audits['link-name']?.score === 1 ? 0 : countItems(audits['link-name']),
    inputsWithoutLabel: audits['label']?.score === 1 ? 0 : countItems(audits['label']),
    contrastIssues: audits['color-contrast']?.score === 1 ? 0 : countItems(audits['color-contrast']),
  };
}

function extractPageStats(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lhr: any,
): PerformanceResult['pageStats'] {
  const audits = lhr.audits || {};
  const breakdown: Record<string, { count: number; size: number }> = {};
  let totalTransferSize = 0;
  let totalRequests = 0;

  const resourceSummary = audits['resource-summary'];
  if (resourceSummary?.details?.items) {
    for (const item of resourceSummary.details.items) {
      if (item.resourceType === 'total') {
        totalTransferSize = item.transferSize || 0;
        totalRequests = item.requestCount || 0;
      } else if (item.resourceType && item.resourceType !== 'total') {
        breakdown[item.resourceType] = {
          count: item.requestCount || 0,
          size: item.transferSize || 0,
        };
      }
    }
  }

  const renderBlockingAudit = audits['render-blocking-resources'];
  const renderBlockingResources = renderBlockingAudit?.details?.items?.length ?? 0;

  return {
    totalRequests,
    totalTransferSize,
    totalTransferSizeHuman: formatBytes(totalTransferSize),
    resourceBreakdown: breakdown,
    renderBlockingResources,
  };
}

// ─── Main Analysis ────────────────────────────────────────────────────────────

async function analyzeUrl(
  url: string,
  label: string | null,
  input: ActorInput,
): Promise<PerformanceResult> {
  const errors: string[] = [];
  const debugPort = 9222 + Math.floor(Math.random() * 1000);

  const browser = await chromium.launch({
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      `--remote-debugging-port=${debugPort}`,
    ],
  });

  // Default empty results
  let scores: PerformanceResult['scores'] = {
    performance: 0, seo: 0, accessibility: 0, bestPractices: 0, pwa: 0,
  };
  let cwv: PerformanceResult['coreWebVitals'] = {
    lcp: { value: 0, rating: 'poor', unit: 'ms' },
    fcp: { value: 0, rating: 'poor', unit: 'ms' },
    cls: { value: 0, rating: 'poor', unit: '' },
    ttfb: { value: 0, rating: 'poor', unit: 'ms' },
    tbt: { value: 0, rating: 'poor', unit: 'ms' },
    si: { value: 0, rating: 'poor', unit: 'ms' },
  };
  let pageStats: PerformanceResult['pageStats'] = {
    totalRequests: 0, totalTransferSize: 0, totalTransferSizeHuman: '0 B',
    resourceBreakdown: {}, renderBlockingResources: 0,
  };
  let seoData: SeoData = {
    hasTitle: false, title: null, titleLength: 0,
    hasMetaDescription: false, metaDescription: null, metaDescriptionLength: 0,
    hasViewportMeta: false, hasCanonical: false, hasH1: false, h1Count: 0,
  };
  let a11yData: A11yData = {
    imagesWithoutAlt: 0, linksWithoutText: 0,
    inputsWithoutLabel: 0, contrastIssues: 0,
  };
  let auditDetails: PerformanceResult['auditDetails'] = {
    performance: [], seo: [], accessibility: [], bestPractices: [], pwa: [],
  };
  let pwaResult: PwaCheckResult = {
    score: 0, details: [], hasServiceWorker: false, hasManifest: false,
    isHttps: false, manifestDetails: null,
  };
  let recommendations: Recommendation[] = [];

  try {
    log.info(`Analyzing: ${label ?? url} [${input.device}] via Lighthouse (port ${debugPort})`);

    const { default: lighthouse } = await import('lighthouse');
    const isMobile = input.device === 'mobile';

    // Run Lighthouse (only 4 categories — PWA was removed in v12)
    const result = await lighthouse(url, {
      port: debugPort,
      output: 'json',
      onlyCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
      formFactor: isMobile ? 'mobile' : 'desktop',
      screenEmulation: isMobile
        ? { mobile: true, width: 375, height: 812, deviceScaleFactor: 2, disabled: false }
        : { mobile: false, width: 1280, height: 800, deviceScaleFactor: 1, disabled: false },
      throttling: isMobile
        ? { cpuSlowdownMultiplier: 4, downloadThroughputKbps: 1600, uploadThroughputKbps: 750, rttMs: 150, requestLatencyMs: 0, throughputKbps: 0 }
        : { cpuSlowdownMultiplier: 1, downloadThroughputKbps: 10240, uploadThroughputKbps: 10240, rttMs: 40, requestLatencyMs: 0, throughputKbps: 0 },
      maxWaitForLoad: input.requestTimeout,
    });

    if (!result?.lhr) {
      throw new Error('Lighthouse returned no results');
    }

    const lhr = result.lhr;

    // Extract Lighthouse scores (0-1 -> 0-100)
    const lhScores = {
      performance: Math.round((lhr.categories?.performance?.score ?? 0) * 100),
      seo: Math.round((lhr.categories?.seo?.score ?? 0) * 100),
      accessibility: Math.round((lhr.categories?.accessibility?.score ?? 0) * 100),
      bestPractices: Math.round((lhr.categories?.['best-practices']?.score ?? 0) * 100),
    };

    // Extract Core Web Vitals
    const audits = lhr.audits || {};
    cwv = {
      lcp: rateLcp(audits['largest-contentful-paint']?.numericValue ?? 0),
      fcp: rateFcp(audits['first-contentful-paint']?.numericValue ?? 0),
      cls: rateCls(audits['cumulative-layout-shift']?.numericValue ?? 0),
      ttfb: rateTtfb(audits['server-response-time']?.numericValue ?? 0),
      tbt: rateTbt(audits['total-blocking-time']?.numericValue ?? 0),
      si: rateSi(audits['speed-index']?.numericValue ?? 0),
    };

    pageStats = extractPageStats(lhr);
    seoData = extractSeoFromLighthouse(lhr);
    a11yData = extractA11yFromLighthouse(lhr);

    // Supplement SEO with actual DOM text values + run PWA check
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(url, { timeout: 15000, waitUntil: 'domcontentloaded' });

      // Get DOM-based SEO details
      const domSeo = await page.evaluate(() => {
        const titleEl = document.querySelector('title');
        const title = titleEl?.textContent?.trim() ?? null;
        const metaDescEl = document.querySelector('meta[name="description"]');
        const metaDescription = metaDescEl?.getAttribute('content')?.trim() ?? null;
        const h1Els = document.querySelectorAll('h1');
        return {
          title,
          titleLength: title?.length ?? 0,
          metaDescription,
          metaDescriptionLength: metaDescription?.length ?? 0,
          hasH1: h1Els.length > 0,
          h1Count: h1Els.length,
        };
      });
      seoData.title = domSeo.title;
      seoData.titleLength = domSeo.titleLength;
      seoData.metaDescription = domSeo.metaDescription;
      seoData.metaDescriptionLength = domSeo.metaDescriptionLength;
      seoData.hasH1 = domSeo.hasH1;
      seoData.h1Count = domSeo.h1Count;

      // Run PWA checks
      pwaResult = await checkPwa(page, url);

      await page.close();
      await context.close();
    } catch (err) {
      log.debug(`DOM supplement/PWA check failed for ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }

    scores = {
      ...lhScores,
      pwa: pwaResult.score,
    };

    // Extract audit details per category
    auditDetails = {
      performance: extractAuditDetails(lhr, 'performance'),
      seo: extractAuditDetails(lhr, 'seo'),
      accessibility: extractAuditDetails(lhr, 'accessibility'),
      bestPractices: extractAuditDetails(lhr, 'best-practices'),
      pwa: pwaResult.details,
    };

    recommendations = buildRecommendations(lhr, cwv, seoData, a11yData, pwaResult);

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(msg);
    log.error(`Failed to analyze ${url}: ${msg}`);
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
  }

  return {
    url,
    label,
    device: input.device,
    coreWebVitals: cwv,
    pageStats,
    seo: seoData,
    accessibility: a11yData,
    scores,
    auditDetails,
    recommendations,
    analyzedAt: new Date().toISOString(),
    errors,
  };
}

// ─── Actor Entry Point ────────────────────────────────────────────────────────

await Actor.init();

try {
  const rawInput = (await Actor.getInput<Partial<ActorInput>>()) ?? {};

  const input: ActorInput = {
    ...INPUT_DEFAULTS,
    ...rawInput,
    urls: rawInput.urls ?? INPUT_DEFAULTS.urls,
  };

  if (!Array.isArray(input.urls) || input.urls.length === 0) {
    throw new Error('Input validation: "urls" must be a non-empty array.');
  }
  for (const urlObj of input.urls) {
    if (!urlObj.url || typeof urlObj.url !== 'string') {
      throw new Error(`Invalid URL entry: ${JSON.stringify(urlObj)}`);
    }
    try {
      new URL(urlObj.url);
    } catch {
      throw new Error(`Invalid URL format: "${urlObj.url}". Include protocol (e.g., https://example.com).`);
    }
  }

  log.info(`Website Performance Analyzer starting — ${input.urls.length} URL(s), device: ${input.device}, powered by Lighthouse`);

  const results: PerformanceResult[] = [];

  // Process URLs sequentially to avoid Chrome debug port conflicts
  for (const urlObj of input.urls) {
    const result = await analyzeUrl(urlObj.url, urlObj.label ?? null, input);
    results.push(result);
    await Actor.pushData(result);

    try {
      await Actor.charge({ eventName: 'url-analyzed', count: 1 });
    } catch {
      // Charging not configured in dev/test
    }

    log.info(
      `Done: ${result.label ?? result.url} — perf: ${result.scores.performance}, seo: ${result.scores.seo}, a11y: ${result.scores.accessibility}, bp: ${result.scores.bestPractices}, pwa: ${result.scores.pwa} | ${result.recommendations.filter((r) => r.priority === 'high').length} high-priority fixes`,
    );
  }

  // Summary
  const avg = (key: keyof PerformanceResult['scores']) =>
    Math.round(results.reduce((s, r) => s + r.scores[key], 0) / results.length);
  const totalHighRecs = results.reduce(
    (s, r) => s + r.recommendations.filter((rec) => rec.priority === 'high').length, 0,
  );

  log.info(`=== Analysis Complete ===`);
  log.info(`URLs analyzed: ${results.length}`);
  log.info(`Avg scores — Performance: ${avg('performance')}, SEO: ${avg('seo')}, Accessibility: ${avg('accessibility')}, Best Practices: ${avg('bestPractices')}, PWA: ${avg('pwa')}`);
  log.info(`Total high-priority recommendations: ${totalHighRecs}`);

} catch (err) {
  log.error(`Actor failed: ${err}`);
  throw err;
} finally {
  await Actor.exit();
}
