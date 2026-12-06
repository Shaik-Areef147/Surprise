/* SplitStage — two synced panels, swappable media, one-click export.
   No dependencies. Works on any static host. */
(() => {
  'use strict';

  /* ---------- helpers ---------- */
  const $  = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const fmt = s => { s = isFinite(s) ? s : 0; return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('splitstage.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('splitstage.' + k, JSON.stringify(v)); } catch { /* private mode */ } }
  };
  const easeOut = t => 1 - Math.pow(1 - t, 3);
  const hash = i => (Math.imul(i + 1, 2654435761) >>> 0) / 4294967295;

  /* ---------- state ---------- */
  const stage = $('#stage');
  const makeSlot = side => {
    const panel = $('#panel' + side);
    const canvas = $('canvas.fx', panel);
    return {
      side, panel, media: $('.media', panel), video: $('video', panel), canvas, ctx: canvas.getContext('2d'),
      mode: 'original',                 // 'original' | 'pictures' | 'custom'
      origSrc: $('video', panel).getAttribute('src'),
      customVideo: null,                // { url, name }
      pics: [],                         // { id, src(canvas), thumb(dataURL), name }
      effect: store.get('effect' + side, 'pixel'),
      secPer: store.get('sec' + side, 4),
      muted: side === 'B',              // right side muted by default so two soundtracks don't clash
      gain: null
    };
  };
  const slots = { A: makeSlot('A'), B: makeSlot('B') };
  const list = [slots.A, slots.B];

  const S = {
    playing: false, started: false, buffering: false, exporting: false,
    t: 0, D: 1, rate: 1, loop: store.get('loop', true),
    layout: store.get('layout', 'side'), tab: 'B',
    dirty: true, last: performance.now(), audio: null, cancelExport: false
  };

  const isVid = s => s.mode !== 'pictures';

  /* ---------- toast ---------- */
  let toastTimer;
  function toast(msg, ms = 2600) {
    const el = $('#toast'); el.textContent = msg; el.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  /* ---------- timeline / master clock ---------- */
  function picCycle(s) { return Math.max(1, s.pics.length) * s.secPer; }

  function masterSlot() {
    let best = null, bd = 0;
    for (const s of list) {
      if (!isVid(s)) continue;
      const d = s.video.duration;
      if (isFinite(d) && d > bd + 0.01) { best = s; bd = d; }
    }
    return best;
  }

  function recompute() {
    const m = masterSlot();
    if (m) S.D = m.video.duration;
    else S.D = Math.max(6, ...list.filter(s => !isVid(s)).map(picCycle));
    list.forEach(s => { s.video.loop = s !== m; s.video.playbackRate = S.rate; });
    $('#tDur').textContent = fmt(S.D);
    S.t = clamp(S.t, 0, S.D);
    S.dirty = true;
  }

  function seekVideo(v, t) {
    return new Promise(res => {
      if (v.readyState >= 2 && Math.abs(v.currentTime - t) < 0.02) return res();
      let done = false;
      const fin = () => { if (done) return; done = true; v.removeEventListener('seeked', fin); res(); };
      v.addEventListener('seeked', fin);
      try { v.currentTime = t; } catch { fin(); }
      setTimeout(fin, 1500);
    });
  }

  function seekAll(t) {
    S.t = clamp(t, 0, S.D);
    const m = masterSlot();
    const jobs = [];
    for (const s of list) {
      if (!isVid(s)) continue;
      const d = s.video.duration;
      if (!isFinite(d) || d <= 0) continue;
      jobs.push(seekVideo(s.video, s === m ? Math.min(S.t, d - 0.001) : S.t % d));
    }
    S.dirty = true;
    return Promise.all(jobs);
  }

  async function playAll() {
    if (S.t >= S.D - 0.05) await seekAll(0);
    S.playing = true; S.started = true; S.last = performance.now();
    $('#bigPlay').hidden = true;
    for (const s of list) if (isVid(s)) s.video.play().catch(() => {});
    updatePlayBtn();
  }

  function pauseAll() {
    S.playing = false;
    list.forEach(s => s.video.pause());
    updatePlayBtn();
  }

  function togglePlay() { S.playing ? pauseAll() : playAll(); }

  function handleEnd() {
    if (S.exporting) { S.playing = false; list.forEach(s => s.video.pause()); return; }
    if (S.loop) { seekAll(0).then(() => { if (S.playing) list.forEach(s => isVid(s) && s.video.play().catch(() => {})); }); }
    else { pauseAll(); S.t = S.D; S.dirty = true; }
  }

  function syncFollowers() {
    const m = masterSlot();
    for (const s of list) {
      if (!isVid(s) || s === m) continue;
      const v = s.video, d = v.duration;
      if (!isFinite(d) || d <= 0 || v.seeking) continue;
      const target = S.t % d;
      const diff = ((v.currentTime - target + d / 2) % d + d) % d - d / 2;   // circular distance
      if (Math.abs(diff) > 0.3) { try { v.currentTime = target; } catch { /* ignore */ } }
    }
    for (const s of list) {
      if (!isVid(s)) continue;
      const want = S.playing && !(S.buffering && s !== m);
      if (want && s.video.paused) s.video.play().catch(() => {});
      if (!want && !s.video.paused) s.video.pause();
    }
  }

  /* ---------- picture effects ---------- */
  const dimsOf = src => ({ w: src.width || src.naturalWidth, h: src.height || src.naturalHeight });
  function coverRect(sw, sh, dw, dh, zoom = 1, px = .5, py = .5) {
    const s = Math.max(dw / sw, dh / sh) * zoom;
    const w = sw * s, h = sh * s;
    return { x: (dw - w) * px, y: (dh - h) * py, w, h };
  }
  function drawCover(ctx, src, dw, dh, zoom, px, py) {
    const { w, h } = dimsOf(src); if (!w) return;
    const r = coverRect(w, h, dw, dh, zoom, px, py);
    ctx.drawImage(src, r.x, r.y, r.w, r.h);
  }

  const tiny = document.createElement('canvas');
  const tinyCtx = tiny.getContext('2d', { willReadFrequently: true });
  function drawPixelated(ctx, src, w, h, block) {
    if (block <= 1.2) { drawCover(ctx, src, w, h, 1, .5, .5); return; }
    const tw = Math.max(1, Math.ceil(w / block)), th = Math.max(1, Math.ceil(h / block));
    tiny.width = tw; tiny.height = th;
    tinyCtx.imageSmoothingEnabled = true;
    drawCover(tinyCtx, src, tw, th, 1, .5, .5);
    const prev = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tiny, 0, 0, tw, th, 0, 0, tw * block, th * block);
    ctx.imageSmoothingEnabled = prev;
  }
  function scanlines(ctx, w, h, amount, t) {
    if (amount <= 0.02) return;
    ctx.fillStyle = `rgba(0,0,0,${0.34 * amount})`;
    for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1.6);
    const y = ((t * 0.55) % 1) * h;                              // moving scan bar
    const g = ctx.createLinearGradient(0, y - 60, 0, y + 60);
    g.addColorStop(0, 'rgba(77,240,184,0)'); g.addColorStop(.5, `rgba(77,240,184,${.22 * amount})`); g.addColorStop(1, 'rgba(77,240,184,0)');
    ctx.fillStyle = g; ctx.fillRect(0, y - 60, w, 120);
  }

  const gridCache = new WeakMap();
  function getGrid(src, cols, rows) {
    let m = gridCache.get(src); if (!m) { m = new Map(); gridCache.set(src, m); }
    const key = cols + 'x' + rows;
    if (m.has(key)) return m.get(key);
    tiny.width = cols; tiny.height = rows;
    tinyCtx.imageSmoothingEnabled = true;
    drawCover(tinyCtx, src, cols, rows, 1, .5, .5);
    const d = tinyCtx.getImageData(0, 0, cols, rows).data;
    const css = new Array(cols * rows);
    for (let i = 0; i < cols * rows; i++) css[i] = `rgb(${d[i * 4]},${d[i * 4 + 1]},${d[i * 4 + 2]})`;
    m.set(key, css);
    return css;
  }

  const FX = {
    pixel(ctx, w, h, cur, nxt, p, t, multi) {
      const IN = .5, OUT = .88;
      if (p < OUT) {
        const k = 1 - easeOut(clamp(p / IN, 0, 1));
        drawPixelated(ctx, cur, w, h, Math.pow(2, k * 6));
        scanlines(ctx, w, h, k, t);
      } else {
        const q = (p - OUT) / (1 - OUT);
        drawPixelated(ctx, cur, w, h, Math.pow(2, q * 5));
        if (multi) { ctx.globalAlpha = q; drawPixelated(ctx, nxt, w, h, 64); ctx.globalAlpha = 1; }
        scanlines(ctx, w, h, q * .6, t);
      }
    },
    dots(ctx, w, h, cur, nxt, p, t) {
      const cols = w < 420 ? 48 : 64, cell = w / cols, rows = Math.ceil(h / cell);
      const css = getGrid(cur, cols, rows);
      const g = clamp(p / .5, 0, 1);
      const photoA = clamp((p - .5) / .18, 0, 1) * (1 - clamp((p - .9) / .1, 0, 1));
      ctx.fillStyle = '#05070d'; ctx.fillRect(0, 0, w, h);
      const fade = 1 - clamp((p - .9) / .1, 0, 1);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const i = r * cols + c;
          const reveal = easeOut(clamp(g * 1.7 - hash(i) * .7, 0, 1));
          if (reveal <= 0.01) continue;
          const rad = cell * .54 * reveal * (photoA > 0 ? 1 : fade);
          ctx.fillStyle = css[i];
          if (cell < 8) { const s = rad * 2; ctx.fillRect(c * cell + cell / 2 - rad, r * cell + cell / 2 - rad, s, s); }
          else { ctx.beginPath(); ctx.arc(c * cell + cell / 2, r * cell + cell / 2, rad, 0, 6.2832); ctx.fill(); }
        }
      }
      if (photoA > 0) { ctx.globalAlpha = photoA; drawCover(ctx, cur, w, h, 1, .5, .5); ctx.globalAlpha = 1; }
      scanlines(ctx, w, h, (1 - g) * .6, t);
    },
    kenburns(ctx, w, h, cur, nxt, p, t, multi) {
      const zoomed = (src, q) => drawCover(ctx, src, w, h, 1.04 + .14 * q, .35 + .3 * q, .4 + .2 * q);
      if (!multi) { zoomed(cur, Math.sin(Math.PI * p)); return; }
      zoomed(cur, p);
      const F = .86;
      if (p > F) { ctx.globalAlpha = (p - F) / (1 - F); zoomed(nxt, 0); ctx.globalAlpha = 1; }
    },
    fade(ctx, w, h, cur, nxt, p, t, multi) {
      drawCover(ctx, cur, w, h, 1, .5, .5);
      const F = .8;
      if (multi && p > F) { ctx.globalAlpha = (p - F) / (1 - F); drawCover(ctx, nxt, w, h, 1, .5, .5); ctx.globalAlpha = 1; }
    }
  };

  function drawPictures(slot, ctx, x, y, w, h, t) {
    ctx.save();
    ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip(); ctx.translate(x, y);
    ctx.fillStyle = '#05070d'; ctx.fillRect(0, 0, w, h);
    const n = slot.pics.length;
    if (!n) {
      ctx.fillStyle = '#8b93b0'; ctx.font = `600 ${Math.round(w / 18)}px system-ui,sans-serif`;
      ctx.textAlign = 'center'; ctx.fillText('Add your pictures →', w / 2, h / 2);
    } else {
      const per = slot.secPer, cycle = per * n;
      const tt = ((t % cycle) + cycle) % cycle;
      const idx = Math.floor(tt / per), p = (tt - idx * per) / per;
      FX[slot.effect](ctx, w, h, slot.pics[idx].src, slot.pics[(idx + 1) % n].src, p, tt, n > 1);
    }
    ctx.restore();
  }

  function drawVideoCover(ctx, v, x, y, w, h) {
    if (!v.videoWidth) return;
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    const r = coverRect(v.videoWidth, v.videoHeight, w, h);
    ctx.drawImage(v, x + r.x, y + r.y, r.w, r.h);
    ctx.restore();
  }

  /* ---------- canvas sizing ---------- */
  function sizeCanvases() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    for (const s of list) {
      const r = s.media.getBoundingClientRect();
      const w = clamp(Math.round(r.width * dpr), 2, 720), h = Math.round(w * 16 / 9);
      if (s.canvas.width !== w || s.canvas.height !== h) { s.canvas.width = w; s.canvas.height = h; S.dirty = true; }
    }
  }
  new ResizeObserver(sizeCanvases).observe(stage);

  /* ---------- main loop ---------- */
  function tick(now) {
    const dt = Math.min(0.1, (now - S.last) / 1000); S.last = now;
    if (S.playing) {
      const m = masterSlot();
      if (m) { if (!m.video.paused && m.video.readyState >= 2 && !m.video.seeking) S.t = m.video.currentTime; }
      else { S.t += dt * S.rate; if (S.t >= S.D) { S.t = S.D; handleEnd(); } }
      syncFollowers();
      S.dirty = true;
    }
    if (S.dirty) {
      for (const s of list) if (!isVid(s)) drawPictures(s, s.ctx, 0, 0, s.canvas.width, s.canvas.height, S.t);
      S.dirty = false;
    }
    updateTransport();
    requestAnimationFrame(tick);
  }

  /* ---------- UI: transport ---------- */
  const seek = $('#seek');
  let scrubbing = false;
  function updatePlayBtn() { $('#btnPlay').textContent = S.playing ? '❚❚' : '▶'; }
  function updateTransport() {
    $('#tCur').textContent = fmt(S.t);
    if (!scrubbing) {
      const v = S.D ? Math.round(S.t / S.D * 1000) : 0;
      seek.value = v; seek.style.setProperty('--p', (v / 10) + '%');
    }
  }
  seek.addEventListener('pointerdown', () => { scrubbing = true; });
  window.addEventListener('pointerup', () => { scrubbing = false; });
  seek.addEventListener('input', () => {
    seek.style.setProperty('--p', (seek.value / 10) + '%');
    const t = seek.value / 1000 * S.D;
    seekAll(t);
    $('#tCur').textContent = fmt(t);
  });
  $('#btnPlay').addEventListener('click', togglePlay);
  $('#bigPlay').addEventListener('click', playAll);
  $('#rate').addEventListener('change', e => { S.rate = +e.target.value; list.forEach(s => s.video.playbackRate = S.rate); });
  $('#loop').checked = S.loop;
  $('#loop').addEventListener('change', e => { S.loop = e.target.checked; store.set('loop', S.loop); });

  list.forEach(s => {
    s.video.addEventListener('loadedmetadata', recompute);
    s.video.addEventListener('ended', () => { if (s === masterSlot() && S.playing) handleEnd(); });
    s.video.addEventListener('waiting', () => { if (s === masterSlot()) S.buffering = true; });
    ['playing', 'canplay'].forEach(ev => s.video.addEventListener(ev, () => { if (s === masterSlot()) S.buffering = false; }));
    s.video.addEventListener('error', () => { if (s.mode !== 'pictures') toast('Could not load the video for the ' + (s.side === 'A' ? 'left' : 'right') + ' side.'); });
    s.media.addEventListener('click', () => { if (S.started) togglePlay(); else playAll(); });
  });

  /* ---------- layout / fullscreen ---------- */
  function applyLayout() {
    stage.dataset.layout = S.layout;
    $('#btnLayout').textContent = S.layout === 'side' ? '⇄ Side by side' : '⇅ Stacked';
    store.set('layout', S.layout); S.dirty = true; sizeCanvases();
  }
  $('#btnLayout').addEventListener('click', () => { S.layout = S.layout === 'side' ? 'stack' : 'side'; applyLayout(); });
  $('#btnFull').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else (stage.requestFullscreen || stage.webkitRequestFullscreen || (() => toast('Fullscreen is not supported here.'))).call(stage);
  });
  document.addEventListener('fullscreenchange', () => setTimeout(sizeCanvases, 80));

  /* ---------- audio / mute ---------- */
  function applyMute(s) {
    const btn = $('[data-act="mute"]', s.panel);
    btn.textContent = s.muted ? '🔇' : '🔊';
    btn.setAttribute('aria-label', (s.muted ? 'Unmute ' : 'Mute ') + (s.side === 'A' ? 'left' : 'right') + ' panel');
    if (s.gain) { s.video.muted = false; s.gain.gain.value = s.muted ? 0 : 1; }
    else s.video.muted = s.muted;
  }
  list.forEach(s => {
    applyMute(s);
    $('[data-act="mute"]', s.panel).addEventListener('click', e => { e.stopPropagation(); s.muted = !s.muted; applyMute(s); });
    $('[data-act="edit"]', s.panel).addEventListener('click', e => {
      e.stopPropagation(); setTab(s.side);
      $('.studio').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  /* Audio graph is built only when exporting, so normal playback never depends on WebAudio. */
  function buildAudioGraph() {
    if (S.audio) return S.audio;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      const ctx = new AC();
      const monitor = ctx.createGain(); monitor.connect(ctx.destination);
      const rec = ctx.createMediaStreamDestination();
      list.forEach(s => {
        const src = ctx.createMediaElementSource(s.video);
        const g = ctx.createGain(); g.gain.value = s.muted ? 0 : 1;
        src.connect(g); g.connect(monitor); g.connect(rec);
        s.gain = g; s.video.muted = false;
      });
      S.audio = { ctx, monitor, rec };
      return S.audio;
    } catch (e) { console.warn('Audio graph failed', e); return null; }
  }

  /* ---------- studio ---------- */
  const picsBox = $('#picsBox'), customBox = $('#customBox'), originalBox = $('#originalBox');
  const slot = () => slots[S.tab];

  function setTab(side) {
    S.tab = side;
    $$('.tabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === side));
    renderStudio();
  }
  $$('.tabs button').forEach(b => b.addEventListener('click', () => setTab(b.dataset.tab)));

  function labelFor(s) {
    if (s.mode === 'pictures') {
      const n = s.pics.length, names = { pixel: 'Pixel reveal', dots: 'Dot mosaic', kenburns: 'Slow zoom', fade: 'Crossfade' };
      return `${n} picture${n === 1 ? '' : 's'} · ${names[s.effect]}`;
    }
    if (s.mode === 'custom') return s.customVideo ? s.customVideo.name : 'My video';
    return 'Original video';
  }

  function renderStudio() {
    const s = slot();
    $$('.seg button').forEach(b => b.classList.toggle('on', b.dataset.mode === s.mode));
    picsBox.hidden = s.mode !== 'pictures';
    customBox.hidden = s.mode !== 'custom';
    originalBox.hidden = s.mode !== 'original';
    $('#effect').value = s.effect;
    $('#secPer').value = s.secPer; $('#secPerVal').textContent = s.secPer;
    $('#secPer').style.setProperty('--p', ((s.secPer - 1.5) / 8.5 * 100) + '%');
    $('#customName').textContent = s.customVideo ? s.customVideo.name : 'It replaces this side and stays in sync.';
    const ul = $('#thumbs'); ul.innerHTML = '';
    s.pics.forEach((p, i) => {
      const li = document.createElement('li');
      li.innerHTML = `<img alt="Picture ${i + 1}" src="${p.thumb}"><span class="n">${i + 1}</span>
        <div class="ops"><button type="button" data-op="left" aria-label="Move earlier">◀</button>
        <button type="button" class="del" data-op="del" aria-label="Remove">✕</button>
        <button type="button" data-op="right" aria-label="Move later">▶</button></div>`;
      li.addEventListener('click', e => {
        const op = e.target.dataset.op; if (!op) return;
        if (op === 'del') s.pics.splice(i, 1);
        else { const j = i + (op === 'left' ? -1 : 1); if (j < 0 || j >= s.pics.length) return; [s.pics[i], s.pics[j]] = [s.pics[j], s.pics[i]]; }
        picsChanged(s);
      });
      ul.appendChild(li);
    });
    $$('[data-label]').forEach(el => { el.textContent = labelFor(slots[el.closest('.panel').dataset.side]); });
  }

  function picsChanged(s) { recompute(); renderStudio(); S.dirty = true; }

  function showVideoEl(s, on) {
    s.video.hidden = !on; s.canvas.hidden = on;
    if (!on) s.video.pause();
  }

  async function setMode(s, mode) {
    if (mode === 'custom' && !s.customVideo) { $('#fileVid').click(); return; }
    s.mode = mode;
    if (mode === 'pictures') { showVideoEl(s, false); sizeCanvases(); }
    else {
      showVideoEl(s, true);
      const want = mode === 'custom' ? s.customVideo.url : s.origSrc;
      if (!s.video.src.endsWith(want) && s.video.getAttribute('src') !== want) {
        s.video.src = want; s.video.load();
        await new Promise(r => { s.video.addEventListener('loadedmetadata', r, { once: true }); setTimeout(r, 4000); });
      }
    }
    recompute();
    await seekAll(S.t);
    if (S.playing) list.forEach(x => isVid(x) && x.video.play().catch(() => {}));
    renderStudio();
  }
  $$('.seg button').forEach(b => b.addEventListener('click', () => setMode(slot(), b.dataset.mode)));

  /* image loading: downscale big phone photos once so effects stay smooth */
  const MAX_SIDE = 1600;
  function loadImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file), img = new Image();
      img.onload = () => {
        const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        const t = document.createElement('canvas'); t.width = 120; t.height = 213;
        const tc = t.getContext('2d'); const r = coverRect(c.width, c.height, 120, 213); tc.drawImage(c, r.x, r.y, r.w, r.h);
        URL.revokeObjectURL(url);
        resolve({ id: Math.random().toString(36).slice(2), src: c, thumb: t.toDataURL('image/jpeg', .75), name: file.name });
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(file.name)); };
      img.src = url;
    });
  }

  async function addPictures(s, files) {
    const imgs = [...files].filter(f => f.type.startsWith('image/'));
    if (!imgs.length) { toast('Please choose image files (JPG, PNG, WebP).'); return; }
    const res = await Promise.allSettled(imgs.map(loadImage));
    const ok = res.filter(r => r.status === 'fulfilled').map(r => r.value);
    const bad = res.length - ok.length;
    s.pics.push(...ok);
    if (bad) toast(`${bad} file${bad > 1 ? 's' : ''} could not be read (HEIC photos need converting to JPG).`, 4000);
    if (ok.length) { if (s.mode !== 'pictures') await setMode(s, 'pictures'); else picsChanged(s); S.dirty = true; }
  }

  function setCustomVideo(s, file) {
    if (!file || !file.type.startsWith('video/')) { toast('Please choose a video file.'); return; }
    if (s.customVideo) URL.revokeObjectURL(s.customVideo.url);
    s.customVideo = { url: URL.createObjectURL(file), name: file.name };
    s.video.removeAttribute('src');
    setMode(s, 'custom');
  }

  $('#fileImgs').addEventListener('change', e => { addPictures(slot(), e.target.files); e.target.value = ''; });
  $('#fileVid').addEventListener('change', e => { setCustomVideo(slot(), e.target.files[0]); e.target.value = ''; });
  $$('.dropzone').forEach(z => {
    z.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('input', z).click(); } });
    ['dragenter', 'dragover'].forEach(ev => z.addEventListener(ev, e => { e.preventDefault(); z.classList.add('over'); }));
    ['dragleave', 'drop'].forEach(ev => z.addEventListener(ev, () => z.classList.remove('over')));
    z.addEventListener('drop', e => { e.preventDefault(); routeFiles(slot(), e.dataTransfer.files); });
  });
  function routeFiles(s, files) {
    const arr = [...files];
    const v = arr.find(f => f.type.startsWith('video/'));
    if (arr.some(f => f.type.startsWith('image/'))) addPictures(s, arr);
    else if (v) setCustomVideo(s, v);
  }
  list.forEach(s => {
    ['dragenter', 'dragover'].forEach(ev => s.panel.addEventListener(ev, e => { e.preventDefault(); s.panel.classList.add('drop'); }));
    ['dragleave', 'drop'].forEach(ev => s.panel.addEventListener(ev, () => s.panel.classList.remove('drop')));
    s.panel.addEventListener('drop', e => { e.preventDefault(); setTab(s.side); routeFiles(s, e.dataTransfer.files); });
  });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => e.preventDefault());

  $('#effect').addEventListener('change', e => { const s = slot(); s.effect = e.target.value; store.set('effect' + s.side, s.effect); S.dirty = true; renderStudio(); });
  $('#secPer').addEventListener('input', e => {
    const s = slot(); s.secPer = +e.target.value; store.set('sec' + s.side, s.secPer);
    $('#secPerVal').textContent = s.secPer; e.target.style.setProperty('--p', ((s.secPer - 1.5) / 8.5 * 100) + '%');
    recompute();
  });
  $('#btnReset').addEventListener('click', async () => {
    for (const s of list) { s.pics = []; await setMode(s, 'original'); s.muted = s.side === 'B'; applyMute(s); }
    await seekAll(0); renderStudio(); toast('Both sides restored.');
  });

  /* ---------- export (records both panels into ONE video) ---------- */
  function pickMime() {
    const c = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    return c.find(m => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  }
  let lastExportUrl = null;

  async function exportVideo() {
    if (S.exporting) return;
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
      toast('This browser cannot record video. Use the ready-made MP4 in the Studio panel.', 4500); return;
    }
    if (location.protocol === 'file:') { toast('Open the site through a web server (or the deployed link) to export.', 4500); return; }

    const ov = $('#exportOverlay'), bar = $('#exportBar'), link = $('#exportLink'), title = $('#exportTitle'), msg = $('#exportMsg');
    S.exporting = true; S.cancelExport = false;
    ov.hidden = false; link.hidden = true; bar.style.width = '0%'; $('#exportCancel').textContent = 'Cancel';
    title.textContent = 'Recording…'; msg.textContent = 'Keep this tab open and visible. Both panels are being recorded in real time.';
    pauseAll();

    const stacked = S.layout === 'stack', PW = 720, PH = 1280, GAP = 12;
    const W = stacked ? PW : PW * 2 + GAP, H = stacked ? PH * 2 + GAP : PH;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const c = cv.getContext('2d');
    const origins = stacked ? [[0, 0], [0, PH + GAP]] : [[0, 0], [PW + GAP, 0]];

    const audio = buildAudioGraph();
    const stream = cv.captureStream(30);
    if (audio) { await audio.ctx.resume(); audio.rec.stream.getAudioTracks().forEach(t => stream.addTrack(t)); audio.monitor.gain.value = 0; list.forEach(applyMute); }
    const mime = pickMime();
    let rec;
    try { rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 8e6 } : undefined); }
    catch (e) { S.exporting = false; ov.hidden = true; toast('Recording failed to start: ' + e.message, 4500); return; }
    const chunks = []; rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    const stopped = new Promise(r => { rec.onstop = r; });

    const prevLoop = S.loop; S.loop = false;
    await seekAll(0);
    const paint = () => {
      c.fillStyle = '#070a14'; c.fillRect(0, 0, W, H);
      list.forEach((s, i) => {
        const [x, y] = origins[i];
        if (isVid(s)) drawVideoCover(c, s.video, x, y, PW, PH);
        else drawPictures(s, c, x, y, PW, PH, S.t);
      });
    };
    paint(); rec.start(250);
    await playAll();

    await new Promise(resolve => {
      const loop = () => {
        paint();
        bar.style.width = clamp(S.t / S.D * 100, 0, 100).toFixed(1) + '%';
        if (S.cancelExport || !S.playing || S.t >= S.D - 0.04) return resolve();
        requestAnimationFrame(loop);
      };
      loop();
    });
    paint();
    await new Promise(r => setTimeout(r, 200));
    if (rec.state !== 'inactive') rec.stop();
    await stopped;
    pauseAll(); S.loop = prevLoop;
    if (audio) { audio.monitor.gain.value = 1; list.forEach(applyMute); }
    S.exporting = false;

    if (S.cancelExport) { ov.hidden = true; toast('Export cancelled.'); return; }
    const type = rec.mimeType || mime || 'video/webm';
    const blob = new Blob(chunks, { type });
    if (lastExportUrl) URL.revokeObjectURL(lastExportUrl);
    lastExportUrl = URL.createObjectURL(blob);
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    link.href = lastExportUrl; link.download = `splitstage-${Date.now()}.${ext}`; link.hidden = false;
    bar.style.width = '100%'; title.textContent = 'Done ✓';
    msg.textContent = `Your combined video is ready (${(blob.size / 1048576).toFixed(1)} MB, .${ext}).`;
    $('#exportCancel').textContent = 'Close';
    link.click();
  }
  $('#btnExport').addEventListener('click', exportVideo);
  $('#exportCancel').addEventListener('click', () => {
    if (S.exporting) S.cancelExport = true; else $('#exportOverlay').hidden = true;
  });

  /* ---------- keyboard ---------- */
  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'select', 'textarea'].includes(tag) && e.target.type !== 'range') return;
    const k = e.key.toLowerCase();
    if (k === ' ' && tag !== 'button') { e.preventDefault(); togglePlay(); }
    else if (k === 'k') togglePlay();
    else if (k === 'arrowleft') { seekAll(S.t - 2); }
    else if (k === 'arrowright') { seekAll(S.t + 2); }
    else if (k === 'm') { slots.A.muted = !slots.A.muted; applyMute(slots.A); }
    else if (k === 'n') { slots.B.muted = !slots.B.muted; applyMute(slots.B); }
    else if (k === 'l') $('#btnLayout').click();
    else if (k === 'f') $('#btnFull').click();
  });

  /* ---------- boot ---------- */
  applyLayout();
  recompute();
  renderStudio();
  sizeCanvases();
  requestAnimationFrame(tick);

  // tiny hook for automated tests
  window.__splitstage = { S, slots, seekAll, setMode, addPictures, exportVideo };
})();
