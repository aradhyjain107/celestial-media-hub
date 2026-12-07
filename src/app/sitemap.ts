import type { MetadataRoute } from 'next';
import { PAGE_SPECS, getSiteUrl } from '@/lib/agent/siteContent';

export const dynamic = 'force-dynamic';

export default function sitemap(): MetadataRoute.Sitemap {
  const siteUrl = getSiteUrl();

  const pageEntries: MetadataRoute.Sitemap = PAGE_SPECS.map((spec) => ({
    url: spec.path === '/' ? `${siteUrl}/` : `${siteUrl}${spec.path}`,
    lastModified: new Date(spec.lastModified),
    changeFrequency: spec.changeFrequency,
    priority: spec.priority,
  }));

  return [
    ...pageEntries,
    {
      url: `${siteUrl}/mcp`,
      lastModified: new Date('2026-12-07T00:00:00.000Z'),
      changeFrequency: 'weekly',
      priority: 0.8,
    },
  ];
}
