import { IconDownload } from "@tabler/icons-react";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { downloadJournal, type JournalEntry } from "@luftuj/features/automatic/api";
import { useAutomaticJournal } from "@luftuj/features/automatic/hooks";
import { Alert } from "@luftuj/shared/ui/alert";
import { Button } from "@luftuj/shared/ui/button";
import { Card, CardContent, CardHeader } from "@luftuj/shared/ui/card";
import { EmptyState } from "@luftuj/shared/ui/empty-state";
import { notify } from "@luftuj/shared/ui/notify";
import { triggerBlobDownload } from "@luftuj/shared/utils/download";
import { createLogger } from "@luftuj/shared/utils/logger";

const logger = createLogger("JournalCard");

function pad(part: number): string {
  return String(part).padStart(2, "0");
}

/** Local time for the file name, e.g. 20261128-1945. */
function fileTime(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function time(at: string, language: string): string {
  const date = new Date(at);
  const sameDay = date.toDateString() === new Date().toDateString();
  const clock = date.toLocaleTimeString(language);
  return sameDay ? clock : `${date.toLocaleDateString(language)} ${clock}`;
}

interface ValveMove {
  entityId: string;
  from: number | null;
  to: number;
  /** Put back after someone moved it in Home Assistant, not an engine decision. */
  corrected?: boolean;
}

function valveMoves(raw: unknown, t: TFunction): string {
  const valves = (raw as ValveMove[] | undefined) ?? [];
  return valves
    .map((valve) => {
      const move = `${valve.entityId}: ${valve.from ?? "?"}° → ${valve.to}°`;
      return valve.corrected ? `${move} (${t("automatic.journal.corrected")})` : move;
    })
    .join(", ");
}

function summary(entry: JournalEntry, t: TFunction): string {
  const data = entry.data ?? {};
  switch (entry.kind) {
    case "branch":
      return t("automatic.journal.branch", {
        to: t(`automatic.branches.${String(data.to)}`),
      });
    case "valves":
      return valveMoves(data.valves, t);
    case "defaults":
      return `${t(`automatic.journal.defaultsCauses.${String(data.cause)}`)}: ${valveMoves(data.valves, t)}`;
    case "power": {
      const unit = data.unit as { from: number; to: number } | null;
      const review = data.review as { lane: string } | null;
      return t("automatic.journal.power", {
        before: data.before,
        after: data.after,
        unit: unit ? ` (${unit.from} → ${unit.to})` : "",
        lane: review ? ` · ${t(`automatic.journal.lanes.${review.lane}`)}` : "",
      });
    }
    case "cannotRun":
      return data.reason
        ? t(`automatic.reasons.${String(data.reason)}`)
        : t("automatic.journal.canRun");
    case "stop":
      return t("automatic.journal.stop", { source: String(data.source ?? "?") });
    case "rooms":
      return t(`automatic.journal.rooms.${String(data.action)}`, { name: data.name ?? "" });
    default:
      return t(`automatic.journal.kinds.${entry.kind}`);
  }
}

/**
 * What automatic control decided, newest first. The same rows go into the bug report; "Stáhnout" saves the whole
 * week as JSON Lines.
 */
export function JournalCard() {
  const { t, i18n } = useTranslation();
  const { data: entries = [], isError } = useAutomaticJournal();
  const [downloading, setDownloading] = useState(false);

  async function download() {
    setDownloading(true);
    try {
      triggerBlobDownload(
        await downloadJournal(),
        `luftator-automatika-${fileTime(new Date())}.jsonl`,
      );
    } catch (error) {
      logger.error("Journal download failed", { error });
      notify({ message: t("automatic.journal.downloadFailed"), variant: "error" });
    } finally {
      setDownloading(false);
    }
  }

  return (
    <Card>
      <CardHeader
        legend={t("automatic.journal.legend")}
        title={t("automatic.journal.title")}
        description={t("automatic.journal.description")}
        action={
          <Button
            variant="secondary"
            size="sm"
            icon={IconDownload}
            loading={downloading}
            onClick={() => void download()}
          >
            {t("automatic.journal.download")}
          </Button>
        }
      />
      <CardContent>
        {isError && <Alert variant="destructive">{t("automatic.journal.loadFailed")}</Alert>}
        {!isError && entries.length === 0 && <EmptyState title={t("automatic.journal.empty")} />}
        {entries.length > 0 && (
          <ol className="m-0 grid max-h-[420px] list-none gap-1 overflow-y-auto p-0">
            {entries.map((entry) => (
              <li key={entry.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 py-1">
                <span className="code text-muted-foreground tabular-nums">
                  {time(entry.at, i18n.language)}
                </span>
                <span className="caption">
                  <span className="font-medium">{t(`automatic.journal.kinds.${entry.kind}`)}</span>
                  {entry.kind !== "start" && entry.kind !== "parameters" && (
                    <> · {summary(entry, t)}</>
                  )}
                </span>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
