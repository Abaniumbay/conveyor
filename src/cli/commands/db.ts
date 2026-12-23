import { compactDatabase, CompactionError } from "../../db/maintenance";
import { CliError, EXIT } from "../args";
import { loadCommandConfig, printJson, type Command } from "../command";
import { control, ServiceUnavailable } from "../control-client";
import { runningServe } from "../process-lock";
import { formatBytes } from "./operations";

const STOP_FIRST = "the service must be stopped before compaction (conveyor service stop --drain), then started again with conveyor service start";

export const dbVacuum: Command = {
  name: "db vacuum",
  summary: "compact the database file offline to return free pages to the disk",
  details: [
    "Offline maintenance: the service must be stopped first (conveyor service stop), and the command refuses while it runs.",
    "Back up first (conveyor upgrade keeps backups; or copy state/conveyor.sqlite) and have free disk space of roughly twice the database's size on its disk, plus a temporary copy of the compacted data in the temp directory (TMPDIR, which can point to a roomier disk).",
    "It prunes and migrates nothing and does not read settings.retention; run conveyor cleanup first to free rows, this returns the space.",
    "Start the service again with conveyor service start.",
  ].join("\n"),
  async run(context) {
    const config = await loadCommandConfig(context, null);
    // Refuse before the database is opened: an answering service, or a live serve process still starting.
    const answering = await control(context, "GET", "/v1/status").then(() => true, (error: unknown) => {
      if (error instanceof ServiceUnavailable) return false;
      throw error;
    });
    const pid = answering ? null : await runningServe(context.paths.run);
    if (answering || pid) throw new CliError(`Conveyor is running for this home${pid ? ` (pid ${pid})` : ""}: ${STOP_FIRST}`, EXIT.rejected);
    let result;
    try {
      result = compactDatabase(config.settings.database);
    } catch (error) {
      if (error instanceof CompactionError) throw new CliError(error.message, EXIT.failure);
      throw error;
    }
    if (context.json) return printJson(context, { ...result });
    context.out(`Compacted the database: ${formatBytes(result.bytesBefore)} -> ${formatBytes(result.bytesAfter)} (integrity ${result.integrity}). Start the service again with conveyor service start.`);
  },
};
