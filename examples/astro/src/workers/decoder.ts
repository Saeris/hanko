/**
 * The QR decoder, off the main thread.
 *
 * QR only: `/link` accepts approval URLs and nothing else, so reading product barcodes here would only add ways to be wrong.
 */
import { serveDecoder } from "@saeris/handoku/worker";

// No time budget: a worker has no preview to block, so the retry ladder may run to exhaustion.
serveDecoder(self, { timeBudgetMs: 0 });
