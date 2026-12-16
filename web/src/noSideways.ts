/**
 * The screen never moves left or right (Юрій, 16.12: «Рух в ліво право не має бути»).
 * iPhone can still shift the page sideways when the keyboard opens or a field gets focus;
 * whenever the page or the visible area ends up off its left edge, put it back.
 */
function fix() {
  if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
  if (document.documentElement.scrollLeft !== 0) document.documentElement.scrollLeft = 0;
  if (document.body.scrollLeft !== 0) document.body.scrollLeft = 0;
}
window.addEventListener('scroll', fix, { passive: true });
window.visualViewport?.addEventListener('scroll', fix, { passive: true });
window.visualViewport?.addEventListener('resize', fix, { passive: true });
document.addEventListener('focusin', () => { fix(); setTimeout(fix, 50); setTimeout(fix, 350); });
// two fingers pinching the page would zoom it and let it slide; the app has nothing to zoom
document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false } as AddEventListenerOptions);
