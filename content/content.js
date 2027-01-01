/**
 * GRABIX content script: inspects DOM <video>/<audio>/<source> tags,
 * scores which element is the page's primary (main) video, and reports
 * a MAIN_VIDEO_HINT even when the player uses blob:/MediaSource (HLS/DASH).
 */
(() => {
  if (window.__grabixInjected) return;
  window.__grabixInjected = true;

  let lastSentHash = '';

  function isElementVisible(el, rect) {
    if (rect.width < 120 || rect.height < 80) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    return true;
  }

  function scoreDomElement(el, rect) {
    let score = 0;
    const displayArea = rect.width * rect.height;
    score += Math.min(displayArea / 4000, 120);

    const videoArea = (el.videoWidth || 0) * (el.videoHeight || 0);
    if (videoArea >= 1280 * 720) score += 50;
    else if (videoArea >= 640 * 360) score += 25;

    const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0;
    if (duration >= 60) score += 45;
    else if (duration >= 20) score += 20;
    else if (duration > 0 && duration < 10) score -= 45;

    if (!el.paused && el.currentTime > 0) score += 60;
    if (!el.muted) score += 20;
    if (el.loop && el.muted && duration < 15) score -= 60; // typical hover preview
    if (el.controls) score += 15;

    return { score, displayArea, duration };
  }

  function collect() {
    const httpCandidates = [];
    const seen = new Set();
    let bestVideoMeta = null;

    document.querySelectorAll('video, audio').forEach((el) => {
      const isVideo = el.tagName === 'VIDEO';
      const rect = isVideo ? el.getBoundingClientRect() : { width: 0, height: 0 };

      if (isVideo && !isElementVisible(el, rect)) return;

      const { score, displayArea, duration } = isVideo
        ? scoreDomElement(el, rect)
        : { score: 10, displayArea: 0, duration: Number.isFinite(el.duration) ? el.duration : 0 };

      const srcStr = el.currentSrc || el.src || '';
      const isBlob = /^blob:/i.test(srcStr);

      const baseMeta = {
        duration,
        width: el.videoWidth || 0,
        height: el.videoHeight || 0,
        displayArea: Math.round(displayArea),
        domScore: Math.round(score),
        isPlaying: !el.paused && el.currentTime > 0,
        isBlob
      };

      // Track the single best visible <video> regardless of http vs blob
      if (isVideo && (!bestVideoMeta || baseMeta.domScore > bestVideoMeta.domScore)) {
        bestVideoMeta = {
          ...baseMeta,
          src: srcStr
        };
      }

      const add = (url, extra = {}) => {
        if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) return;
        seen.add(url);
        httpCandidates.push({ url, ...baseMeta, isVideo, ...extra });
      };

      if (el.currentSrc) add(el.currentSrc);
      if (el.src) add(el.src);

      el.querySelectorAll('source').forEach((srcEl) => {
        if (srcEl.src) {
          add(srcEl.src, { contentType: srcEl.type || '' });
        }
      });
    });

    // If the winning main video is an HTTP URL, flag it directly
    let bestHttpVideo = null;
    for (const c of httpCandidates) {
      if (!c.isVideo) continue;
      if (!bestHttpVideo || c.domScore > bestHttpVideo.domScore) {
        bestHttpVideo = c;
      }
    }
    if (bestHttpVideo && bestVideoMeta && !bestVideoMeta.isBlob) {
      bestHttpVideo.isMainVideo = true;
    }

    const items = httpCandidates.map(({ isVideo, ...rest }) => rest);
    const mainVideoHint = bestVideoMeta
      ? {
          duration: bestVideoMeta.duration,
          width: bestVideoMeta.width,
          height: bestVideoMeta.height,
          displayArea: bestVideoMeta.displayArea,
          isPlaying: bestVideoMeta.isPlaying,
          isBlob: bestVideoMeta.isBlob,
          domScore: bestVideoMeta.domScore
        }
      : null;

    return { items, mainVideoHint };
  }

  const isTopFrame = (() => {
    try { return window === window.top; } catch { return false; }
  })();

  function getBestPageTitle() {
    if (!isTopFrame) return '';

    const candidates = [
      document.querySelector('meta[property="og:title"]')?.getAttribute('content'),
      document.querySelector('meta[name="twitter:title"]')?.getAttribute('content'),
      document.querySelector('meta[itemprop="name"]')?.getAttribute('content'),
      (() => {
        const h1 = document.querySelector('h1');
        if (!h1) return '';
        const text = (h1.textContent || '').replace(/\s+/g, ' ').trim();
        return text.length >= 4 && text.length <= 160 ? text : '';
      })(),
      document.title
    ];

    for (const raw of candidates) {
      const text = (raw || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (/^(embed|player|video|video player|iframe|index|watch|untitled|loading\.{0,3})$/i.test(text)) {
        continue;
      }
      return text;
    }
    return '';
  }

  function report() {
    const { items, mainVideoHint } = collect();
    const pageTitle = getBestPageTitle();
    if (items.length === 0 && !mainVideoHint && !pageTitle) return;

    const hintHash = mainVideoHint
      ? `${mainVideoHint.isBlob ? 'B' : 'H'}|${Math.round(mainVideoHint.duration)}|${mainVideoHint.width}x${mainVideoHint.height}|${mainVideoHint.isPlaying ? 1 : 0}`
      : 'none';
    const itemsHash = items
      .map((i) => `${i.url}|${i.isMainVideo ? 1 : 0}|${i.isPlaying ? 1 : 0}`)
      .join(';;');
    const hash = `${pageTitle}###${hintHash}###${itemsHash}`;

    if (hash === lastSentHash) return;
    lastSentHash = hash;

    try {
      chrome.runtime.sendMessage({
        type: 'CONTENT_MEDIA_FOUND',
        isTopFrame,
        pageTitle,
        pageUrl: location.href,
        items,
        mainVideoHint
      });
    } catch {
      // Extension context may be invalidated after reload
    }
  }

  setTimeout(report, 900);
  let timer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(report, 800);
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src']
    });
  }

  // Re-score on playback events so blob duration/resolution updates immediately
  const scheduleReport = () => {
    clearTimeout(timer);
    timer = setTimeout(report, 350);
  };
  document.addEventListener('play', scheduleReport, true);
  document.addEventListener('loadedmetadata', scheduleReport, true);
})();
