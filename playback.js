(() => {
  const el = id => document.getElementById(id);
  const watch = el('watch'), video = el('video'), menu = el('playmenu');
  let timer, keyboardFocus = false;
  function show() {
    watch.classList.remove('controls-hidden');
    clearTimeout(timer);
    if (!video.paused && menu.classList.contains('hide')) timer = setTimeout(() => {
      if (!keyboardFocus) watch.classList.add('controls-hidden');
    }, 3000);
  }
  window.showPlaybackControls = show;
  const format = n => Number.isFinite(n) ? `${Math.floor(n/60)}:${String(Math.floor(n%60)).padStart(2,'0')}` : '0:00';
  function update() {
    el('playpause').textContent = video.paused ? '▶' : 'Ⅱ';
    el('playpause').setAttribute('aria-label', video.paused ? 'Play' : 'Pause');
    if (Number.isFinite(video.duration) && video.duration > 0) el('seekbar').value = 1000 * video.currentTime / video.duration;
    el('playtime').textContent = watch.dataset.live === 'true' ? '● LIVE' : `${format(video.currentTime)} / ${format(video.duration)}`;
  }
  function toggle() { if (video.paused) void video.play().catch(() => {}); else video.pause(); show(); }
  function skip(n) { if (watch.dataset.live !== 'true' && Number.isFinite(video.duration)) video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime+n)); show(); }
  el('playpause').onclick = toggle; el('rewind').onclick = () => skip(-10); el('forward').onclick = () => skip(10);
  video.onclick = show; video.addEventListener('play', () => { update(); show(); });
  video.addEventListener('pause', () => { update(); show(); });
  video.addEventListener('timeupdate', update);
  el('seekbar').oninput = e => { if (Number.isFinite(video.duration)) video.currentTime = video.duration * Number(e.target.value)/1000; show(); };
  el('volume').oninput = e => { video.volume = Number(e.target.value); show(); };
  el('playsettings').onclick = () => {
    menu.classList.toggle('hide'); el('playsettings').setAttribute('aria-expanded', String(!menu.classList.contains('hide'))); show();
    const tracks = el('trackmenu'); tracks.replaceChildren();
    for (const [label, list] of [['Subtitles', video.textTracks], ['Audio', video.audioTracks]]) {
      if (!list?.length) continue;
      const select = document.createElement('select'); select.setAttribute('aria-label', label);
      if (label === 'Subtitles') select.add(new Option('Off', '-1'));
      Array.from(list).forEach((t,i) => select.add(new Option(t.label || t.language || `${label} ${i+1}`, String(i))));
      select.onchange = () => Array.from(list).forEach((t,i) => { if (label === 'Subtitles') t.mode = i === Number(select.value) ? 'showing' : 'disabled'; else t.enabled = i === Number(select.value); });
      tracks.append(select);
    }
  };
  el('fullscreen').onclick = async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else if (watch.requestFullscreen) await watch.requestFullscreen(); else watch.classList.toggle('fullscreen-fallback'); }
    catch { watch.classList.toggle('fullscreen-fallback'); }
    show();
  };
  for (const event of ['pointermove','pointerdown','touchstart']) watch.addEventListener(event, () => { keyboardFocus = false; show(); }, {passive:true});
  watch.addEventListener('focusin', show);
  document.addEventListener('keydown', e => {
    if (watch.classList.contains('hide')) return;
    keyboardFocus = e.key === 'Tab' || e.key.startsWith('Arrow'); show();
    if (e.target.matches('input,select,button')) return;
    if (e.key === ' ' || e.key === 'MediaPlayPause') { e.preventDefault(); toggle(); }
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); skip(e.key === 'ArrowLeft' ? -10 : 10); }
    if (e.key === 'Escape' && watch.classList.contains('fullscreen-fallback')) watch.classList.remove('fullscreen-fallback');
  });
})();
