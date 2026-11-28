import {
  Alert,
  Box,
  Button,
  FileButton,
  Group,
  Loader,
  Modal,
  SimpleGrid,
  Stack,
  Table,
  Text,
  useComputedColorScheme,
} from "@mantine/core";
import { useElementSize, useMediaQuery } from "@mantine/hooks";
import { IconFileUpload } from "@tabler/icons-react";
import { useId, useState } from "react";

import { MAX_MISMATCHES, replayAppLog } from "../core/replay.ts";
import type { ReplayMismatch, ReplayResult } from "../core/replay.ts";
import { CO2_AXIS_MIN_PPM, polylinePoints, scaleX, scaleY, yTicks } from "./chart.ts";
import type { Domain } from "./chart.ts";

/** Rows of differences listed; the rest are counted. */
const LISTED_MISMATCHES = 200;
const MAX_LINE_POINTS = 800;
const MIN_VIEW_W = 240;
const MARGIN = { left: 44, right: 8, top: 10, bottom: 22 };
const PLOT_H = 200;
const LABEL_SIZE = 11;
const CO2_AXIS_MIN_TOP_PPM = 1600;
/** A gap longer than this between two runs is time the app did not run the engine. */
const GAP_S = 60;
const ROOM_COLORS = [
  "blue",
  "grape",
  "teal",
  "yellow",
  "indigo",
  "lime",
  "pink",
  "cyan",
  "green",
  "violet",
];

const FIELD_LABEL: Record<ReplayMismatch["field"], string> = {
  branch: "Větev",
  power: "Výkon",
  valve: "Klapka",
  state: "Stav enginu v kontrolním bodě",
};

function paletteColor(name: string, shade: number): string {
  return `var(--mantine-color-${name}-${shade})`;
}

function dateTime(epochSecond: number): string {
  return new Date(epochSecond * 1000).toLocaleString("cs-CZ");
}

function value(entry: string | number | null): string {
  return entry === null ? "—" : String(entry);
}

/** The runs as lines per room, split where the app did not run the engine, at most about 800 points each. */
function roomSegments(result: ReplayResult, roomId: string): { x: number; y: number }[][] {
  const stride = Math.max(1, Math.ceil(result.points.length / MAX_LINE_POINTS));
  const segments: { x: number; y: number }[][] = [];
  let current: { x: number; y: number }[] = [];
  let previousAt: number | null = null;
  result.points.forEach((point, index) => {
    if (previousAt !== null && point.at - previousAt > GAP_S) {
      if (current.length > 0) segments.push(current);
      current = [];
    }
    previousAt = point.at;
    if (index % stride !== 0 && index !== result.points.length - 1) return;
    const co2 = point.co2[roomId];
    if (co2 === null || co2 === undefined) {
      if (current.length > 0) segments.push(current);
      current = [];
      return;
    }
    current.push({ x: point.at, y: co2 });
  });
  if (current.length > 0) segments.push(current);
  return segments;
}

function ReplayChart({ result }: Readonly<{ result: ReplayResult }>) {
  const shade = useComputedColorScheme("light") === "dark" ? 4 : 6;
  const { ref, width } = useElementSize();
  const clipId = useId();
  const viewW = Math.max(MIN_VIEW_W, Math.floor(width));
  const plotW = viewW - MARGIN.left - MARGIN.right;
  const viewH = MARGIN.top + PLOT_H + MARGIN.bottom;
  let highest = CO2_AXIS_MIN_TOP_PPM;
  for (const point of result.points) {
    for (const co2 of Object.values(point.co2)) if (co2 !== null) highest = Math.max(highest, co2);
  }
  const domain: Domain = {
    x0: result.from ?? 0,
    x1: Math.max(result.to ?? 1, (result.from ?? 0) + 1),
    y0: CO2_AXIS_MIN_PPM,
    y1: highest,
  };
  const size = { w: plotW, h: PLOT_H };
  const mismatchTimes = [...new Set(result.mismatches.map((mismatch) => mismatch.at))];
  const thresholds = result.params
    ? [
        { label: "TH1", value: result.params.th1, color: paletteColor("orange", shade) },
        { label: "TH2", value: result.params.th2, color: paletteColor("red", shade) },
      ].filter((threshold) => threshold.value >= domain.y0 && threshold.value <= domain.y1)
    : [];

  return (
    <Stack gap="xs">
      <Group gap="md" wrap="wrap">
        {result.rooms.map((room, index) => (
          <Group key={room.id} gap={6} wrap="nowrap">
            <Box
              aria-hidden
              w={16}
              style={{
                borderTop: `2px solid ${paletteColor(ROOM_COLORS[index % ROOM_COLORS.length], shade)}`,
              }}
            />
            <Text size="xs">{room.name}</Text>
          </Group>
        ))}
        {mismatchTimes.length > 0 && (
          <Group gap={6} wrap="nowrap">
            <Box aria-hidden w={2} h={12} bg={paletteColor("red", shade)} />
            <Text size="xs">rozdíl</Text>
          </Group>
        )}
      </Group>
      <Box ref={ref} style={{ minWidth: 0, overflow: "hidden" }}>
        <svg
          viewBox={`0 0 ${viewW} ${viewH}`}
          width={viewW}
          height={viewH}
          role="img"
          aria-label="CO2 v místnostech z logu aplikace a místa, kde se simulátor rozhodl jinak"
          style={{ display: "block" }}
        >
          <defs>
            <clipPath id={clipId}>
              <rect x={0} y={0} width={plotW} height={PLOT_H} />
            </clipPath>
          </defs>
          <g transform={`translate(${MARGIN.left} ${MARGIN.top})`}>
            {yTicks(domain.y0, domain.y1).map((tick) => {
              const y = scaleY(tick, domain, PLOT_H);
              return (
                <g key={tick}>
                  <line
                    x1={0}
                    x2={plotW}
                    y1={y}
                    y2={y}
                    stroke="var(--mantine-color-default-border)"
                    vectorEffect="non-scaling-stroke"
                  />
                  <text
                    x={-6}
                    y={y + LABEL_SIZE / 3}
                    textAnchor="end"
                    fontSize={LABEL_SIZE}
                    fill="var(--mantine-color-dimmed)"
                  >
                    {tick}
                  </text>
                </g>
              );
            })}
            {mismatchTimes.map((at) => {
              const x = scaleX(at, domain, plotW);
              return (
                <line
                  key={at}
                  x1={x}
                  x2={x}
                  y1={0}
                  y2={PLOT_H}
                  stroke={paletteColor("red", shade)}
                  strokeOpacity={0.5}
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
            {result.rooms.map((room, index) =>
              roomSegments(result, room.id).map((segment) => (
                <polyline
                  key={`${room.id}-${segment[0]?.x}`}
                  clipPath={`url(#${clipId})`}
                  points={polylinePoints(segment, domain, size)}
                  fill="none"
                  stroke={paletteColor(ROOM_COLORS[index % ROOM_COLORS.length], shade)}
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              )),
            )}
            {thresholds.map((threshold) => {
              const y = scaleY(threshold.value, domain, PLOT_H);
              return (
                <g key={threshold.label}>
                  <line
                    x1={0}
                    x2={plotW}
                    y1={y}
                    y2={y}
                    stroke={threshold.color}
                    strokeWidth={1.5}
                    strokeDasharray="6 4"
                    vectorEffect="non-scaling-stroke"
                  />
                  <text
                    x={plotW - 4}
                    y={y - 4}
                    textAnchor="end"
                    fontSize={LABEL_SIZE}
                    fill={threshold.color}
                  >
                    {threshold.label} {threshold.value}
                  </text>
                </g>
              );
            })}
            {[0, 0.5, 1].map((fraction) => {
              let anchor: "start" | "middle" | "end" = "middle";
              if (fraction === 0) anchor = "start";
              else if (fraction === 1) anchor = "end";
              return (
                <text
                  key={fraction}
                  x={fraction * plotW}
                  y={PLOT_H + LABEL_SIZE + 6}
                  textAnchor={anchor}
                  fontSize={LABEL_SIZE}
                  fill="var(--mantine-color-dimmed)"
                >
                  {dateTime(domain.x0 + fraction * (domain.x1 - domain.x0))}
                </text>
              );
            })}
          </g>
        </svg>
      </Box>
    </Stack>
  );
}

function Summary({ result, fileName }: Readonly<{ result: ReplayResult; fileName: string }>) {
  const differing = result.runs - result.matchingRuns;
  let verdict;
  if (result.runs === 0) {
    verdict = (
      <Alert color="yellow" title="Nic k přehrání">
        Soubor neobsahuje žádný běh, který by šel přehrát. Log musí pocházet z verze aplikace, která
        zapisuje běhy enginu, a obsahovat aspoň jedno sestavení enginu nebo kontrolní bod.
      </Alert>
    );
  } else if (differing === 0) {
    verdict = (
      <Alert color="green" title="Rozhoduje stejně">
        Všech {result.runs} běhů rozhodlo v simulátoru stejně jako v aplikaci: větev, výkon i polohy
        klapek.
      </Alert>
    );
  } else {
    verdict = (
      <Alert color="red" title="Rozhoduje jinak">
        {differing} z {result.runs} běhů se liší (úseků s rozdílem: {result.mismatchCount}).
        Aplikace v nich nerozhodla tak, jak by rozhodl engine se stejnými vstupy.
      </Alert>
    );
  }

  return (
    <Stack gap="sm">
      <Text size="sm" c="dimmed">
        {fileName}
      </Text>
      {verdict}
      <SimpleGrid cols={{ base: 2, sm: 5 }} spacing="sm">
        <Stat
          label="Období"
          value={
            result.from === null
              ? "—"
              : `${dateTime(result.from)} – ${dateTime(result.to ?? result.from)}`
          }
        />
        <Stat label="Běhů" value={String(result.runs)} />
        <Stat label="Sestavení enginu" value={String(result.builds)} />
        <Stat
          label="Kontrolní body"
          value={`${result.checkpointsChecked} ověřeno, ${result.checkpointStarts} start`}
          hint="Kontrolní bod je uložený stav enginu jednou za hodinu. Ověřený: stav simulátoru v něm sedí s aplikací. Start: přehrání odsud začalo, protože starší záznamy aplikace už smazala."
        />
        <Stat
          label="Přeskočeno"
          value={String(result.skippedRuns)}
          hint="Běhy před prvním sestavením nebo kontrolním bodem v souboru: není od čeho je přehrát."
        />
      </SimpleGrid>
      {result.badLines > 0 && (
        <Text size="sm" c="dimmed">
          Nečitelných řádků: {result.badLines}
        </Text>
      )}
    </Stack>
  );
}

function Stat({
  label,
  value: text,
  hint,
}: Readonly<{ label: string; value: string; hint?: string }>) {
  return (
    <Stack gap={2} title={hint}>
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text size="sm" fw={600}>
        {text}
      </Text>
    </Stack>
  );
}

function MismatchTable({ result }: Readonly<{ result: ReplayResult }>) {
  if (result.mismatchCount === 0) return null;
  const listed = result.mismatches.slice(0, LISTED_MISMATCHES);
  return (
    <Stack gap="xs">
      <Text fw={600}>Rozdíly</Text>
      <Table.ScrollContainer minWidth={520}>
        <Table striped withTableBorder fz="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Od – do</Table.Th>
              <Table.Th>Běhů</Table.Th>
              <Table.Th>Co</Table.Th>
              <Table.Th>Aplikace</Table.Th>
              <Table.Th>Simulátor</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {listed.map((mismatch, index) => (
              <Table.Tr key={`${mismatch.at}-${mismatch.field}-${mismatch.subject ?? ""}-${index}`}>
                <Table.Td style={{ whiteSpace: "nowrap" }}>
                  {dateTime(mismatch.at)}
                  {mismatch.until > mismatch.at ? ` – ${dateTime(mismatch.until)}` : ""}
                </Table.Td>
                <Table.Td>{mismatch.runs}</Table.Td>
                <Table.Td>
                  {FIELD_LABEL[mismatch.field]}
                  {mismatch.subject ? ` ${mismatch.subject}` : ""}
                </Table.Td>
                <Table.Td>{value(mismatch.app)}</Table.Td>
                <Table.Td>{value(mismatch.simulator)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {result.mismatchCount > listed.length && (
        <Text size="sm" c="dimmed">
          Zobrazeno prvních {listed.length} z {result.mismatchCount} úseků s rozdílem
          {result.mismatchCount > MAX_MISMATCHES ? ` (v grafu prvních ${MAX_MISMATCHES})` : ""}.
        </Text>
      )}
    </Stack>
  );
}

/**
 * "Přehrát log z aplikace": loads the file downloaded in the app (Automatika → Deník → Stáhnout), runs every logged
 * engine run again through the engine and shows whether the app decided the same.
 */
export function ReplayDialog({
  opened,
  onClose,
}: Readonly<{ opened: boolean; onClose: () => void }>) {
  const [result, setResult] = useState<ReplayResult | null>(null);
  const [fileName, setFileName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const phone = useMediaQuery("(max-width: 640px)") ?? false;

  async function load(file: File | null): Promise<void> {
    if (!file) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setFileName(file.name);
    try {
      const text = await file.text();
      // Lets the spinner paint before a week of runs is replayed.
      await new Promise((resolve) => setTimeout(resolve, 0));
      setResult(replayAppLog(text));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="Přehrát log z aplikace"
      size="xl"
      fullScreen={phone}
    >
      <Stack gap="md">
        <Text size="sm">
          V aplikaci stáhněte log (Automatika → Deník → Stáhnout) a načtěte ho sem. Simulátor znovu
          pustí každý běh enginu se stejnými vstupy (čidla, výkon jednotky, parametry, čas) a
          porovná rozhodnutí s aplikací.
        </Text>
        <Group>
          <FileButton
            onChange={(file) => void load(file)}
            accept=".jsonl,.json,.txt,application/x-ndjson"
          >
            {(props) => (
              <Button {...props} leftSection={<IconFileUpload size={18} />} loading={busy}>
                Načíst log
              </Button>
            )}
          </FileButton>
          {busy && <Loader size="sm" />}
        </Group>
        {error && (
          <Alert color="red" title="Log nejde přehrát">
            {error}
          </Alert>
        )}
        {result && (
          <>
            <Summary result={result} fileName={fileName} />
            {result.points.length > 0 && <ReplayChart result={result} />}
            <MismatchTable result={result} />
          </>
        )}
      </Stack>
    </Modal>
  );
}
