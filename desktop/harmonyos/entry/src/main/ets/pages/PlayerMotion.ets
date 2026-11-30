// Only the square record can be scaled without changing its snapshot alignment.
// The playback bar needs ArkWeb's original bottom-anchored snapshots on every frame.
export const INSTALL_PLAYER_MOTION = `(() => {
  const root = document.documentElement;
  const group = '::view-transition-group(np-disc)';
  const pair = '::view-transition-image-pair(np-disc)';
  document.addEventListener('animationstart', event => {
    const kind = root.dataset.vt;
    if (event.pseudoElement !== group || (kind !== 'np-open' && kind !== 'np-close')) return;
    const animation = document.getAnimations().find(a =>
      a.animationName === event.animationName && a.effect?.pseudoElement === group);
    if (!animation || animation.playState !== 'running' || animation.startTime == null) return;
    const frames = animation.effect.getKeyframes();
    if (frames.length !== 2 || !CSS.supports('scale', '0.5')) return;
    const sizes = frames.map(frame => parseFloat(frame.width));
    if (!frames.every((frame, i) => sizes[i] > 0 && sizes[i] === parseFloat(frame.height) &&
        new DOMMatrixReadOnly(frame.transform).is2D) || sizes[0] === sizes[1]) return;
    const size = Math.max(...sizes);
    const style = document.createElement('style');
    const selector = 'html[data-vt="' + kind + '"]';
    const extra = [];
    try {
      // Keep the live rotation and its center as the two record snapshots scale together.
      style.textContent = selector + group + '{width:' + size + 'px!important;height:' + size +
        'px!important}' + selector + pair + '{transform-origin:0 0}';
      for (const target of [group, pair]) {
        const keys = sizes.map((width, i) => Object.assign({ offset: frames[i].offset, easing: frames[i].easing },
          target === pair ? { transform: 'scale(' + width / size + ')' } :
            { transformOrigin: width / 2 + 'px ' + width / 2 + 'px' }));
        const effect = new KeyframeEffect(root, keys, { ...animation.effect.getTiming(), pseudoElement: target });
        if (effect.pseudoElement !== target) return;
        extra.push(new Animation(effect, animation.timeline));
      }
      document.head.append(style);
      extra.forEach(a => { a.play(); a.startTime = animation.startTime; });
      const cleanup = new MutationObserver(() => {
        if (root.dataset.vt === kind) return;
        cleanup.disconnect();
        style.remove();
        extra.forEach(a => a.cancel());
      });
      cleanup.observe(root, { attributes: true, attributeFilter: ['data-vt'] });
    } catch { style.remove(); extra.forEach(a => a.cancel()); }
  });
})()`;
