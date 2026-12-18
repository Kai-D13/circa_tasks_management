import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: 'standalone',
  // TASK-CAMERA-1 (mig 135): route xem ảnh ghép dấu trên server đọc font Việt đi kèm (OFL) bằng đường dẫn runtime ⇒ khai báo để
  // bản standalone (Docker) chép font theo; không phụ thuộc font hệ thống của image Alpine.
  outputFileTracingIncludes: {
    '/api/tasks/photos/[id]': ['./lib/tasks/server/fonts/**/*'],
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
        pathname: '/storage/v1/object/public/**',
      },
      // New production self-host domain
      {
        protocol: 'https',
        hostname: 'database-duocsi.circa.vn',
        pathname: '/storage/v1/object/public/**',
      },
      // Keep old domain during transition — existing DB rows may contain URLs
      // pointing at database.hao-nguyen.site. Remove once all rows are migrated.
      {
        protocol: 'https',
        hostname: 'database.hao-nguyen.site',
        pathname: '/storage/v1/object/public/**',
      },
      // Google Cloud Storage (public bucket) — new uploads when STORAGE_PROVIDER=gcs.
      {
        protocol: 'https',
        hostname: 'storage.googleapis.com',
        pathname: '/duocsi-circa-vn/**',
      },
      // CMS theo sản phẩm (SPEC §8.2, PM): ảnh Product Master — ĐÚNG host + prefix, không wildcard. URL khác prefix ⇒
      // UI dùng ảnh dự phòng (lib/cms/image.ts cmsSafeImageUrl khớp cùng host / prefix).
      {
        protocol: 'https',
        hostname: 'cdn-gcs.thuocsi.vn',
        pathname: '/thuocsi-live/images/**',
      },
    ],
  },
  // /documents → the static usage-guide HTML in /public. Array-form rewrites run
  // after the filesystem check, and /documents has no page, so this serves
  // public/documents.html directly — no React tree, no Supabase queries.
  // (proxy.ts exempts the path from the auth gate.)
  async rewrites() {
    return [
      { source: '/documents', destination: '/documents.html' },
    ]
  },
  // Never cache the service worker so a redeployed sw.js is picked up immediately.
  async headers() {
    return [
      {
        source: '/sw.js',
        headers: [
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
        ],
      },
      // The static usage guide: cache for an hour (it changes only on redeploy),
      // keeping repeat visits free for the server without pinning stale docs.
      {
        source: '/documents',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=3600' },
        ],
      },
      // Never let a shared cache (e.g. Cloudflare) store /login. The page embeds a
      // per-deploy Server Action ID; serving stale cached HTML after a redeploy
      // makes the login POST resolve to a missing action → 500. force-dynamic on
      // the page already does this, but pin the header so no CDN overrides it.
      {
        source: '/login',
        headers: [
          { key: 'Cache-Control', value: 'no-store, must-revalidate' },
        ],
      },
    ]
  },
};

export default nextConfig;
