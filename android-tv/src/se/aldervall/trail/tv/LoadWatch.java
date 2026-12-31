package se.aldervall.trail.tv;

/**
 * Decides when a page load that gives no error, but does not get on either, is started again.
 * A slow load that still makes progress is left alone, and each new try gets more time.
 */
final class LoadWatch {
    static final long FIRST_WAIT_MS = 15000;
    static final long MAX_WAIT_MS = 60000;

    private boolean waiting;
    private boolean started;
    private int tries;
    private int progress;

    /** A load begins: page events that still come from the load before it no longer count. */
    void begin() {
        waiting = true;
        started = false;
        progress = 0;
    }

    /** The load ended with an error, or the app is no longer shown. */
    void stop() {
        waiting = false;
    }

    boolean isWaiting() {
        return waiting;
    }

    void pageStarted() {
        started = true;
    }

    /** True when this is the load we wait for, so the page can be shown. */
    boolean pageFinished() {
        if (!started) return false;
        waiting = false;
        tries = 0;
        return true;
    }

    /** True when the load got further, so it gets its full time again. */
    boolean progressed(int percent) {
        if (!waiting || !started || percent <= progress) return false;
        progress = percent;
        return true;
    }

    /** The load hung: returns the number of the next try. */
    int hung() {
        tries += 1;
        return tries + 1;
    }

    long waitMs() {
        return Math.min(FIRST_WAIT_MS << Math.min(tries, 2), MAX_WAIT_MS);
    }
}
