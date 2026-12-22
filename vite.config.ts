import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const rootDir = fileURLToPath(new URL(".", import.meta.url));

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/** 빌드가 끝나면 dist의 파일 목록으로 오프라인 서비스 워커를 만든다. */
function offlineServiceWorker(): Plugin {
  let base = "/";
  return {
    name: "yeobaek-offline-service-worker",
    apply: "build",
    configResolved(config) {
      base = config.base.endsWith("/") ? config.base : `${config.base}/`;
    },
    closeBundle() {
      const outDir = resolve(rootDir, "dist");
      const hash = createHash("sha1");
      const assets = listFiles(outDir)
        .map((file) => relative(outDir, file).split(sep).join("/"))
        .filter((file) => file !== "sw.js")
        .sort()
        .map((file) => `${base}${file}`);
      // index.html은 탐색 요청의 오프라인 대체 파일로도 쓴다.
      assets.push(base);
      for (const urlPath of [...new Set(assets)].sort()) {
        hash.update(urlPath);
        const file = urlPath === base ? "index.html" : urlPath.slice(base.length);
        hash.update(readFileSync(join(outDir, file)));
      }
      const cacheName = `yeobaek-shell-${hash.digest("hex").slice(0, 12)}`;
      const indexUrl = `${base}index.html`;
      const uniqueAssets = [...new Set(assets)].sort();

      const source = `/* 여백 오프라인 캐시 — 빌드할 때 자동으로 만들어집니다. */
const CACHE = ${JSON.stringify(cacheName)};
const BASE = ${JSON.stringify(base)};
const INDEX = ${JSON.stringify(indexUrl)};
const ASSETS = ${JSON.stringify(uniqueAssets)};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key.startsWith("yeobaek-shell-") && key !== CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(INDEX, copy));
          }
          return response;
        })
        .catch(() => caches.match(INDEX)),
    );
    return;
  }

  if (!url.pathname.startsWith(BASE)) return;
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.ok && response.type === "basic") {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    }),
  );
});
`;
      writeFileSync(join(outDir, "sw.js"), source, "utf8");
    },
  };
}

/** 배포본에는 외부 연결을 막는 CSP를 넣는다. (개발 서버의 HMR은 방해하지 않도록 빌드에만 적용) */
function productionCsp(): Plugin {
  return {
    name: "yeobaek-production-csp",
    apply: "build",
    transformIndexHtml(html) {
      const meta =
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:; font-src \'self\'; connect-src \'none\'; worker-src \'self\'; manifest-src \'self\'; base-uri \'self\'; form-action \'none\'" />';
      return html.replace("<head>", `<head>\n    ${meta}`);
    },
  };
}

export default defineConfig({
  // GitHub Pages 프로젝트 사이트 주소(https://wbmaker2.github.io/yeobaek-hwp-slim/)에 맞춘다.
  base: "/yeobaek-hwp-slim/",
  plugins: [offlineServiceWorker(), productionCsp()],
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
  },
  build: {
    target: "es2022",
    cssTarget: "es2022",
  },
});
