import { IconEdit } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { useRooms, useSaveValveDefault, useValveDefaults } from "@luftuj/features/automatic/hooks";
import { fetchValves } from "@luftuj/features/valves/api";
import { Alert } from "@luftuj/shared/ui/alert";
import { Button } from "@luftuj/shared/ui/button";
import { Card, CardContent, CardHeader } from "@luftuj/shared/ui/card";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@luftuj/shared/ui/dialog";
import { EmptyState } from "@luftuj/shared/ui/empty-state";
import { Field } from "@luftuj/shared/ui/field";
import { NumberInput } from "@luftuj/shared/ui/number-input";
import { RadioGroup } from "@luftuj/shared/ui/radio-group";
import { Skeleton } from "@luftuj/shared/ui/skeleton";

interface OutsideValve {
  entityId: string;
  name: string;
  /** Null: automatic control leaves the valve alone. */
  position: number | null;
}

type Choice = "keep" | "open" | "custom";

/** A custom position starts here: the "room not used yet" case from the testers. */
const CUSTOM_START = 75;

function choiceFor(position: number | null): Choice {
  if (position === null) return "keep";
  return position === 0 ? "open" : "custom";
}

function ValveDefaultDialog({
  valve,
  onOpenChange,
}: Readonly<{ valve: OutsideValve; onOpenChange: (open: boolean) => void }>) {
  const { t } = useTranslation();
  const save = useSaveValveDefault();
  const [choice, setChoice] = useState<Choice>(choiceFor(valve.position));
  const [custom, setCustom] = useState(
    valve.position !== null && valve.position !== 0 ? valve.position : CUSTOM_START,
  );

  function submit() {
    const positionByChoice: Record<Choice, number | null> = { keep: null, open: 0, custom };
    save.mutate(
      { entityId: valve.entityId, position: positionByChoice[choice] },
      { onSuccess: () => onOpenChange(false) },
    );
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader
          legend={valve.name}
          title={t("automatic.valveDefaults.dialogTitle")}
          description={t("automatic.valveDefaults.dialogDescription")}
        />
        <DialogBody className="grid gap-4">
          <RadioGroup
            value={choice}
            onValueChange={(value) => setChoice(value as Choice)}
            aria-label={t("automatic.valveDefaults.dialogTitle")}
            items={[
              {
                value: "keep",
                label: t("automatic.valveDefaults.options.keep"),
                description: t("automatic.valveDefaults.options.keepDescription"),
              },
              {
                value: "open",
                label: t("automatic.valveDefaults.options.open"),
                description: t("automatic.valveDefaults.options.openDescription"),
              },
              {
                value: "custom",
                label: t("automatic.valveDefaults.options.custom"),
                description: t("automatic.valveDefaults.options.customDescription"),
              },
            ]}
          />
          {choice === "custom" && (
            <Field label={t("automatic.valveDefaults.positionLabel")}>
              <NumberInput
                value={custom}
                min={0}
                max={90}
                step={5}
                unit="°"
                onValueChange={setCustom}
              />
            </Field>
          )}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("ui.cancel")}
          </Button>
          <Button onClick={submit} loading={save.isPending}>
            {t("automatic.actions.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Valves outside the set-up rooms (exhausts, rooms without a sensor) and the position automatic control gives them
 * when it takes over and in the safe state. Automatic control does not regulate them.
 */
export function ValveDefaultsCard() {
  const { t } = useTranslation();
  const rooms = useRooms();
  const defaults = useValveDefaults();
  const valves = useQuery({ queryKey: ["automatic", "valves"], queryFn: fetchValves });
  const [editing, setEditing] = useState<OutsideValve | null>(null);

  const outside = useMemo<OutsideValve[]>(() => {
    const held = new Set(
      (rooms.data ?? []).filter((room) => room.setUp).flatMap((room) => room.valves),
    );
    const positions = new Map((defaults.data ?? []).map((d) => [d.entityId, d.position]));
    const names = new Map((valves.data ?? []).map((valve) => [valve.entityId, valve.name]));
    // A valve missing from Home Assistant keeps its row while it has a default, so it can be cleared.
    const entities = new Set([...names.keys(), ...positions.keys()]);
    return [...entities]
      .filter((entityId) => !held.has(entityId))
      .map((entityId) => ({
        entityId,
        name: names.get(entityId) ?? entityId,
        position: positions.get(entityId) ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [rooms.data, defaults.data, valves.data]);

  const isLoading = rooms.isLoading || defaults.isLoading || valves.isLoading;
  const isError = rooms.isError || defaults.isError || valves.isError;

  return (
    <Card>
      <CardHeader
        legend={t("automatic.valveDefaults.legend")}
        title={t("automatic.valveDefaults.title")}
        description={t("automatic.valveDefaults.description")}
      />
      <CardContent>
        {isLoading && <Skeleton className="h-24" />}
        {isError && <Alert variant="destructive">{t("automatic.valveDefaults.loadFailed")}</Alert>}
        {!isLoading && !isError && outside.length === 0 && (
          <EmptyState
            title={t("automatic.valveDefaults.empty")}
            description={t("automatic.valveDefaults.emptyDescription")}
          />
        )}
        {!isLoading && outside.length > 0 && (
          <ul className="m-0 flex list-none flex-col p-0">
            {outside.map((valve) => (
              <li
                key={valve.entityId}
                className="flex items-center gap-3 border-t border-border py-2.5 first:border-t-0 first:pt-0 last:pb-0"
              >
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <span className="label truncate" title={valve.name}>
                    {valve.name}
                  </span>
                  {valve.name !== valve.entityId && (
                    <span className="code truncate text-muted-foreground" title={valve.entityId}>
                      {valve.entityId}
                    </span>
                  )}
                </div>
                <span
                  className={
                    valve.position === null
                      ? "caption text-muted-foreground"
                      : "readout-sm tabular-nums"
                  }
                >
                  {valve.position === null
                    ? t("automatic.valveDefaults.keep")
                    : t("automatic.valveDefaults.position", { position: valve.position })}
                </span>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  icon={IconEdit}
                  aria-label={t("automatic.valveDefaults.edit", { name: valve.name })}
                  onClick={() => setEditing(valve)}
                />
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      {editing && (
        <ValveDefaultDialog
          key={editing.entityId}
          valve={editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        />
      )}
    </Card>
  );
}
