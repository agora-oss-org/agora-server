// Logs an error that can repeat for every waiting client, without writing a line for each: the first at once,
// then one line with the count of the others when the interval ends.
import { logger } from "./logger.js";

export function burstLog(message: string, intervalMs: number): () => void {
  let timer: NodeJS.Timeout | null = null;
  let more = 0;
  return () => {
    if (timer) { more++; return; }
    logger.error(message);
    timer = setTimeout(() => {
      timer = null;
      if (more > 0) logger.error(`${message} (${more} more in the last ${intervalMs / 1000} s)`);
      more = 0;
    }, intervalMs);
    timer.unref();
  };
}
