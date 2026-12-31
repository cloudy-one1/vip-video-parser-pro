// Optional companion for a direct player iframe. No network calls or media URLs.
(() => {
  'use strict';
  if (parent === window || parent !== top) return;
  const app = 'https://cloudy-one1.github.io';
  let started = false;
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (
      started ||
      event.source !== parent ||
      event.origin !== app ||
      data?.type !== 'vvpro:watch:1' ||
      typeof data.id !== 'string' ||
      !/^[a-f0-9]{32}$/.test(data.id)
    )
      return;
    started = true;
    let state, sentAt;
    const send = (status) => {
      if (state === status && (status === 'inactive' || performance.now() - sentAt < 5000)) return;
      sentAt = performance.now();
      state = status;
      parent.postMessage({ type: 'vvpro:status:1', id: data.id, status }, app);
    };
    send('ready');
    // Observe only one clearly visible, large video. Nested frames, small banners,
    // and pages with no video stay unknown. A frame is not proof of content identity.
    let current,
      previous,
      failureSince,
      moving = 0;
    let lastProgress,
      tracked = false;
    const timer = setInterval(() => {
      const now = performance.now();

      const visible = [...document.querySelectorAll('video')].filter((v) => {
        const box = v.getBoundingClientRect(),
          style = getComputedStyle(v);
        const width = Math.min(innerWidth, box.right) - Math.max(0, box.left);
        const height = Math.min(innerHeight, box.bottom) - Math.max(0, box.top);
        return (
          width > 0 &&
          height > 0 &&
          width * height >= innerWidth * innerHeight * 0.3 &&
          style.visibility === 'visible' &&
          Number(style.opacity) > 0
        );
      });
      const v = visible.length === 1 ? visible[0] : null;
      if (v !== current || document.hidden) {
        if (tracked) send('inactive');
        tracked = false;
        current = v;
        previous = null;
        moving = 0;
        failureSince = null;
      }
      if (!v || document.hidden) return;
      if (v.error && [2, 3, 4].includes(v.error.code)) {
        failureSince ??= now;
        if (now - failureSince >= 2000) {
          clearInterval(timer);
          send('media-error');
        }
        return;
      }
      failureSince = null;
      const quality = v.getVideoPlaybackQuality?.();
      const rendered = quality && quality.totalVideoFrames - quality.droppedVideoFrames;
      if (v.paused || v.ended || v.seeking || !Number.isFinite(rendered)) {
        if (tracked) send('inactive');
        lastProgress = now;
        previous = null;
        moving = 0;
        return;
      }
      const advanced = previous && v.currentTime > previous.time && rendered > previous.frames;
      moving = advanced && v.readyState >= 2 && v.videoWidth ? moving + 1 : 0;
      if (advanced) lastProgress = now;
      previous = { time: v.currentTime, frames: rendered };
      if (moving >= 4) {
        tracked = true;
        send('frames');
      } else if (['frames', 'stalled'].includes(state) && now - lastProgress >= 5000) send('stalled');
    }, 350);
    window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
  });
})();
