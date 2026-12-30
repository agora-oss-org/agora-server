import { context, createContextKey } from "@opentelemetry/api";

// The key OpenTelemetry's own suppressTracing() sets.
const SUPPRESS_TRACING = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING");

/** Runs `run` with tracing off. For requests whose address is itself a secret: their span would carry it. */
export const untraced = <T>(run: () => Promise<T>): Promise<T> =>
  context.with(context.active().setValue(SUPPRESS_TRACING, true), run);
