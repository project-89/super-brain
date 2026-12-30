import type { Pool } from "pg";

/**
 * Without a listener, Node ends the process when Postgres drops a connection between queries.
 * The pool discards the broken client itself, and the next query reports any continuing outage.
 */
export function tolerateConnectionLoss(pool: Pool): void {
  pool.on("error", () => undefined);
  pool.on("connect", (client) => { client.on("error", () => undefined); });
}
