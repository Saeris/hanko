/**
 * The QR decoder, off the main thread.
 *
 * QR only: `/link` accepts approval URLs and nothing else, so reading product barcodes here would only add ways to be wrong.
 */
import { serveDecoder } from "@saeris/handoku/worker";

// A worker has no preview to block, so it can afford far more than the 120ms default. A second is enough for a hard frame and still lets the next one in.
serveDecoder(self, { timeBudgetMs: 1000 });
