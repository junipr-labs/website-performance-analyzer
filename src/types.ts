export interface ActorInput {
  urls: Array<{ url: string; label?: string }>;
  device: 'mobile' | 'desktop';
  maxConcurrency: number;
  requestTimeout: number;
}

export interface MetricResult {
  value: number;
  rating: 'good' | 'needs-improvement' | 'poor';
  unit: string;
}

export interface Recommendation {
  priority: 'high' | 'medium' | 'low';
  category: 'performance' | 'seo' | 'accessibility' | 'best-practices' | 'pwa';
  title: string;
  description: string;
}

export interface LighthouseAuditDetail {
  id: string;
  title: string;
  description: string;
  score: number | null;
  displayValue?: string;
}

export interface PerformanceResult {
  url: string;
  label: string | null;
  device: string;
  // Core Web Vitals from Lighthouse
  coreWebVitals: {
    lcp: MetricResult;       // Largest Contentful Paint
    fcp: MetricResult;       // First Contentful Paint
    cls: MetricResult;       // Cumulative Layout Shift
    ttfb: MetricResult;      // Time to First Byte
    tbt: MetricResult;       // Total Blocking Time
    si: MetricResult;        // Speed Index
  };
  // Page stats from Lighthouse
  pageStats: {
    totalRequests: number;
    totalTransferSize: number;
    totalTransferSizeHuman: string;
    resourceBreakdown: Record<string, { count: number; size: number }>;
    renderBlockingResources: number;
  };
  // SEO audit details
  seo: {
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
  };
  // Accessibility audit details
  accessibility: {
    imagesWithoutAlt: number;
    linksWithoutText: number;
    inputsWithoutLabel: number;
    contrastIssues: number;
  };
  // Overall scores (0-100) from Lighthouse
  scores: {
    performance: number;
    seo: number;
    accessibility: number;
    bestPractices: number;
    pwa: number;
  };
  // Key audit details per category
  auditDetails: {
    performance: LighthouseAuditDetail[];
    seo: LighthouseAuditDetail[];
    accessibility: LighthouseAuditDetail[];
    bestPractices: LighthouseAuditDetail[];
    pwa: LighthouseAuditDetail[];
  };
  // Prioritized recommendations
  recommendations: Recommendation[];
  analyzedAt: string;
  errors: string[];
}
