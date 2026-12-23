/**
 * Tests for Toast's per-anchor queueing (frontend/js/common/Toast.js).
 *
 * Every toast anchored to the same element is positioned at the identical spot, so before #4895 they drew on top of
 * one another — two cards in one rectangle, and two `role="status"` regions live at once. Explore alone can raise six
 * over `#pano`. The queue is what makes that safe, and it is easy to get subtly wrong (a successor mounting during its
 * predecessor's fade, a cancelled toast leaving the anchor stuck), so each of those cases is pinned here.
 *
 * A fresh class is loaded per test because the queue lives in static state.
 */

import { loadModules, mockModule } from './loader.js';

mockModule('i18next', () => ({ default: { t: (key) => key } }));

/** Every `.ps-toast` currently in the document. */
const mounted = () => document.querySelectorAll('.ps-toast');

/** The message text of each mounted toast, in DOM order. */
const mountedMessages = () => [...mounted()].map((el) => el.querySelector('.ps-toast__message').textContent);

describe('Toast queueing', () => {
  let Toast;
  let anchorA;
  let anchorB;

  beforeEach(async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    // A fresh class per test: the live/waiting maps are static, so a shared one would leak between cases.
    ({ Toast } = await loadModules('frontend/js/common/Toast.js'));
    anchorA = document.createElement('div');
    anchorB = document.createElement('div');
    document.body.append(anchorA, anchorB);
  });

  /** Advances past a toast of `duration` and the fade that follows it. */
  const elapse = (duration) => vi.advanceTimersByTime(duration + Toast.FADE_MS);

  it('shows the first toast and holds the second back', () => {
    Toast.show({ message: 'first', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'second', reference: anchorA, duration: 1000 });

    expect(mountedMessages()).toEqual(['first']);
  });

  it('shows the queued toast once its predecessor has faded, never during the fade', () => {
    Toast.show({ message: 'first', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'second', reference: anchorA, duration: 1000 });

    // The dismiss timer has fired but the fade is still running: the spot is not free yet.
    vi.advanceTimersByTime(1000);
    expect(mountedMessages()).toEqual(['first']);

    vi.advanceTimersByTime(Toast.FADE_MS);
    expect(mountedMessages()).toEqual(['second']);
  });

  it('never has two live status regions on one anchor', () => {
    Toast.show({ message: 'first', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'second', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'third', reference: anchorA, duration: 1000 });

    for (const expected of ['first', 'second', 'third']) {
      expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
      expect(mountedMessages()).toEqual([expected]);
      elapse(1000);
    }
    expect(mounted()).toHaveLength(0);
  });

  it('does not serialize toasts on different anchors', () => {
    Toast.show({ message: 'on A', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'on B', reference: anchorB, duration: 1000 });

    expect(mountedMessages()).toEqual(['on A', 'on B']);
  });

  it('drops a queued toast that is dismissed before its turn, and promotes the one behind it', () => {
    Toast.show({ message: 'first', reference: anchorA, duration: 1000 });
    const cancelled = Toast.show({ message: 'cancelled', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'third', reference: anchorA, duration: 1000 });

    cancelled.dismiss();
    elapse(1000);

    expect(mountedMessages()).toEqual(['third']);
  });

  it('frees the anchor once the live toast goes when the only one waiting was dismissed first', () => {
    Toast.show({ message: 'first', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'cancelled', reference: anchorA, duration: 1000 }).dismiss();
    elapse(1000);

    expect(mounted()).toHaveLength(0);
    Toast.show({ message: 'later', reference: anchorA, duration: 1000 });
    expect(mountedMessages()).toEqual(['later']);
  });

  it('releases the anchor when the only toast is dismissed early', () => {
    const first = Toast.show({ message: 'first', reference: anchorA, duration: 0 });
    first.dismiss();
    vi.advanceTimersByTime(Toast.FADE_MS);

    Toast.show({ message: 'later', reference: anchorA, duration: 0 });
    expect(mountedMessages()).toEqual(['later']);
  });

  it('holds a toast raised while its anchor is held until the anchor is released', () => {
    Toast.hold(anchorA);
    Toast.show({ message: 'held', reference: anchorA, duration: 1000 });
    vi.advanceTimersByTime(5000);
    expect(mounted()).toHaveLength(0);

    Toast.release(anchorA);
    expect(mountedMessages()).toEqual(['held']);
  });

  it('takes the toast on screen down when its anchor is held, and shows it first, with its full time, after', () => {
    Toast.show({ message: 'live', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'next', reference: anchorA, duration: 1000 });
    vi.advanceTimersByTime(900);

    Toast.hold(anchorA);
    expect(mounted()).toHaveLength(0);
    vi.advanceTimersByTime(5000);
    expect(mounted()).toHaveLength(0);

    Toast.release(anchorA);
    vi.advanceTimersByTime(900);
    expect(mountedMessages()).toEqual(['live']);
    elapse(100);
    expect(mountedMessages()).toEqual(['next']);
  });

  it('lets a toast already fading out finish, and holds the next until release', () => {
    Toast.show({ message: 'fading', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'next', reference: anchorA, duration: 1000 });
    vi.advanceTimersByTime(1000);

    Toast.hold(anchorA);
    expect(mountedMessages()).toEqual(['fading']);
    vi.advanceTimersByTime(Toast.FADE_MS);
    expect(mounted()).toHaveLength(0);

    Toast.release(anchorA);
    expect(mountedMessages()).toEqual(['next']);
  });

  it('keeps a focused toast that is taken down waiting, though Chrome reports it losing focus', () => {
    Toast.show({ message: 'focused', reference: anchorA, duration: 1000 });
    const el = mounted()[0];
    el.dispatchEvent(new FocusEvent('focusin'));

    Toast.hold(anchorA);
    el.dispatchEvent(new FocusEvent('focusout'));
    elapse(5000);
    Toast.release(anchorA);

    expect(mountedMessages()).toEqual(['focused']);
  });

  it('drops a toast dismissed while held back', () => {
    const live = Toast.show({ message: 'live', reference: anchorA, duration: 1000 });
    Toast.hold(anchorA);
    live.dismiss();
    Toast.release(anchorA);

    expect(mounted()).toHaveLength(0);
  });

  it('does not hold the toasts of other anchors', () => {
    Toast.hold(anchorA);
    Toast.show({ message: 'on B', reference: anchorB, duration: 1000 });

    expect(mountedMessages()).toEqual(['on B']);
  });

  it('calls onShow once, when the toast first appears', () => {
    const onShow = vi.fn();
    Toast.show({ message: 'first', reference: anchorA, duration: 1000 });
    Toast.show({ message: 'second', reference: anchorA, duration: 1000, onShow });
    expect(onShow).not.toHaveBeenCalled();

    elapse(1000);
    expect(onShow).toHaveBeenCalledTimes(1);
    Toast.hold(anchorA);
    Toast.release(anchorA);
    expect(mountedMessages()).toEqual(['second']);
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it('queues anchorless toasts against each other, since they share one position', () => {
    Toast.show({ message: 'first', duration: 1000 });
    Toast.show({ message: 'second', duration: 1000 });

    expect(mountedMessages()).toEqual(['first']);
    elapse(1000);
    expect(mountedMessages()).toEqual(['second']);
  });
});
