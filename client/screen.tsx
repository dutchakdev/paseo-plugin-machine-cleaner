import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text as NativeText, type TextProps, StyleSheet, TextInput, View } from "react-native";
import type { Artifact, ArtifactFact, CleanupGroup, DiskUsage } from "../shared/cleanup";
import {
  cachesRpc,
  cleanItemRpc,
  diskUsageRpc,
  largeFilesRpc,
  measureRpc,
  scanRpc,
} from "../shared/cleanup";
import { formatBytes, formatWhen, isoToMs } from "../shared/format";
import { estimateSelection, isLowSpace } from "./space";
import {
  cleanSelected,
  configure,
  dismissError,
  ensureHost,
  getSnapshot,
  startScan,
  subscribe,
  toggleGroup,
  toggleItem,
} from "./scan-store";

type Colors = PluginScreenProps["theme"]["colors"];
type TabId = "overview" | "findings" | "operations";
type CategoryId = "all" | "paseo" | "caches" | "large-files";
type RiskId = "all" | "safe" | "review" | "destructive";
const TAB_OPTIONS: readonly { id: TabId; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "findings", label: "Findings" },
  { id: "operations", label: "Operations" },
];

const CATEGORY_OPTIONS: readonly { id: CategoryId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "paseo", label: "Paseo" },
  { id: "caches", label: "Caches" },
  { id: "large-files", label: "Large files" },
];

const RISK_OPTIONS: readonly { id: RiskId; label: string }[] = [
  { id: "all", label: "All risk" },
  { id: "safe", label: "Safe" },
  { id: "review", label: "Review" },
  { id: "destructive", label: "Risky" },
];

const CATEGORY_META: Record<Exclude<CategoryId, "all">, { icon: string; title: string; description: string }> = {
  paseo: {
    icon: "Sparkles",
    title: "Paseo artifacts",
    description: "Worktrees, workspaces, plugin leftovers, branches and logs.",
  },
  caches: {
    icon: "Database",
    title: "Developer caches",
    description: "Package-manager and build caches. Each tool rebuilds them on demand.",
  },
  "large-files": {
    icon: "FileWarning",
    title: "Large files",
    description: "Individual files above the threshold in the configured roots.",
  },
};

function riskColor(risk: Artifact["risk"], colors: Colors): string {
  if (risk === "destructive") return colors.statusDanger;
  if (risk === "review") return colors.statusWarning;
  return colors.statusSuccess;
}

function factColor(fact: ArtifactFact, colors: Colors): string {
  switch (fact.tone) {
    case "danger":
      return colors.statusDanger;
    case "warning":
      return colors.statusWarning;
    case "success":
      return colors.statusSuccess;
    case "muted":
      return colors.foregroundMuted;
    default:
      return colors.foreground;
  }
}

function matchesQuery(item: Artifact, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return (
    item.title.toLowerCase().includes(needle) ||
    item.detail.toLowerCase().includes(needle) ||
    (item.path ?? "").toLowerCase().includes(needle) ||
    item.facts.some((fact) => `${fact.label} ${fact.value}`.toLowerCase().includes(needle))
  );
}

function Checkbox({
  checked,
  onPress,
  colors,
  label,
  disabled,
}: {
  checked: boolean;
  onPress(): void;
  colors: Colors;
  label: string;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled: disabled ?? false }}
      accessibilityLabel={label}
      disabled={disabled}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 21,
        height: 21,
        borderRadius: 6,
        borderWidth: 1.5,
        borderColor: checked ? colors.accent : colors.border,
        backgroundColor: checked ? colors.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
        marginTop: 1,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      {checked ? <Icon name="Check" size={13} color={colors.accentForeground} /> : null}
    </Pressable>
  );
}

function ActionButton({
  label,
  icon,
  onPress,
  colors,
  variant,
  disabled,
  busy,
  compact,
}: {
  label: string;
  icon?: string;
  onPress(): void;
  colors: Colors;
  variant: "primary" | "secondary" | "danger" | "ghost";
  disabled?: boolean;
  busy?: boolean;
  compact?: boolean;
}) {
  const background =
    variant === "primary"
      ? colors.accent
      : variant === "danger"
        ? colors.statusDanger
        : variant === "ghost"
          ? "transparent"
          : colors.surface2;
  const foreground =
    variant === "primary" || variant === "danger" ? colors.accentForeground : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled ?? false, busy: busy ?? false }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
        paddingHorizontal: compact ? 14 : 18,
        paddingVertical: compact ? 10 : 11,
        borderRadius: 9,
        backgroundColor: background,
        borderWidth: variant === "ghost" ? 1 : 0,
        borderColor: colors.border,
        opacity: disabled ? 0.4 : pressed ? 0.85 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={foreground} />
      ) : icon ? (
        <Icon name={icon} size={16} color={foreground} />
      ) : null}
      <Text style={{ color: foreground, fontSize: 14, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  colors,
  label,
  disabled,
}: {
  value: T;
  options: readonly { id: T; label: string }[];
  onChange(value: T): void;
  colors: Colors;
  label: string;
  disabled?: boolean;
}) {
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{
        alignSelf: "flex-start",
        maxWidth: "100%",
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 2,
        padding: 3,
        borderRadius: 9,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      {options.map((option) => {
        const active = option.id === value;
        return (
          <Pressable
            key={option.id}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ checked: active, disabled: disabled ?? false }}
            disabled={disabled}
            onPress={() => onChange(option.id)}
            style={({ pressed }) => ({
              minHeight: 28,
              paddingHorizontal: 11,
              justifyContent: "center",
              borderRadius: 7,
              backgroundColor: pressed || active ? colors.surface2 : "transparent",
            })}
          >
            <Text
              style={{
                color: active ? colors.foreground : colors.foregroundMuted,
                fontSize: 12,
                fontWeight: active ? "600" : "500",
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function FactsLine({ facts, colors }: { facts: readonly ArtifactFact[]; colors: Colors }) {
  if (facts.length === 0) return null;
  return (
    <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 15, marginTop: 3 }}>
      {facts.map((fact, index) => (
        <Text key={`${fact.label}:${index}`}>
          {index > 0 ? " · " : ""}
          <Text style={{ color: factColor(fact, colors) }}>
            {fact.label}: {fact.value}
          </Text>
        </Text>
      ))}
    </Text>
  );
}

function ArtifactRow({
  item,
  checked,
  onToggle,
  onShowDetails,
  colors,
}: {
  item: Artifact;
  checked: boolean;
  onToggle(): void;
  onShowDetails(): void;
  colors: Colors;
}) {
  const updatedMs = isoToMs(item.updatedAt);
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4 }}>
      <Pressable
        onPress={onToggle}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingVertical: 10,
          paddingHorizontal: 6,
          marginHorizontal: -6,
          borderRadius: 8,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <Checkbox checked={checked} onPress={onToggle} colors={colors} label={`Select ${item.title}`} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, fontWeight: "500", flexShrink: 1 }}>
              {item.title}
            </Text>
            {item.risk !== "safe" ? (
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: riskColor(item.risk, colors) }} />
            ) : null}
          </View>
          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16, marginTop: 2 }}>
            {item.detail}
          </Text>
          <FactsLine facts={item.facts} colors={colors} />
        </View>
        <View style={{ alignItems: "flex-end", marginTop: 1 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            {item.bytesKnown ? formatBytes(item.bytes) : "—"}
          </Text>
          {!item.bytesKnown ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 10.5, marginTop: 2 }}>not measured</Text>
          ) : item.kind === "branch" ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 10.5, marginTop: 2 }}>ref only</Text>
          ) : null}
          {updatedMs !== null ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 10.5, marginTop: 2 }}>
              {formatWhen(updatedMs)}
            </Text>
          ) : null}
        </View>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Details for ${item.title}`}
        hitSlop={8}
        onPress={onShowDetails}
        style={({ pressed }) => ({
          marginTop: 8,
          padding: 4,
          borderRadius: 6,
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Icon name="Info" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}

function GroupCard({
  group,
  selected,
  onToggleItem,
  onToggleGroup,
  onShowDetails,
  colors,
  compact,
}: {
  group: CleanupGroup;
  selected: Set<string>;
  onToggleItem(id: string): void;
  onToggleGroup(group: CleanupGroup): void;
  onShowDetails(item: Artifact): void;
  colors: Colors;
  compact: boolean;
}) {
  const selectedCount = group.items.filter((item) => selected.has(item.id)).length;
  const allSelected = group.items.length > 0 && selectedCount === group.items.length;
  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 14,
        padding: compact ? 12 : 16,
      }}
    >
      <Pressable
        onPress={() => onToggleGroup(group)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          opacity: pressed ? 0.8 : 1,
        })}
      >
        <Checkbox
          checked={allSelected}
          onPress={() => onToggleGroup(group)}
          colors={colors}
          label={`Select all in ${group.title}`}
        />
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 }}>
              <Icon name={group.icon} size={16} color={colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>
                {group.title}
              </Text>
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              {selectedCount}/{group.items.length} · {formatBytes(group.bytes)}
            </Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17, marginTop: 3 }}>
            {group.description}
          </Text>
        </View>
      </Pressable>
      <View style={{ marginTop: 8 }}>
        {group.items.map((item, index) => (
          <View key={item.id}>
            {index > 0 ? <View style={{ height: 1, backgroundColor: colors.border, marginLeft: 31 }} /> : null}
            <ArtifactRow
              item={item}
              checked={selected.has(item.id)}
              onToggle={() => onToggleItem(item.id)}
              onShowDetails={() => onShowDetails(item)}
              colors={colors}
            />
          </View>
        ))}
      </View>
    </View>
  );
}

function CategoryCard({
  id,
  groups,
  status,
  colors,
  compact,
  onOpen,
}: {
  id: Exclude<CategoryId, "all">;
  groups: readonly CleanupGroup[];
  status: "ready" | "pending" | "unchecked";
  colors: Colors;
  compact: boolean;
  onOpen(): void;
}) {
  const meta = CATEGORY_META[id];
  const items = groups.flatMap((group) => group.items);
  const bytes = items.reduce((sum, item) => sum + (item.bytesKnown ? item.bytes : 0), 0);
  const unknown = items.filter((item) => !item.bytesKnown).length;
  const top = compact ? [] : items
    .filter((item) => item.bytesKnown)
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, 2);
  const size = status === "ready" && (items.length === 0 || unknown < items.length) ? formatBytes(bytes) : "—";
  const count = `${items.length} item${items.length === 1 ? "" : "s"}`;
  const detail = status === "ready"
    ? count + (unknown ? ` · ${unknown} unmeasured` : "")
    : status === "unchecked" ? "Deep scan only" : "Scanning…";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${meta.title}, ${size}, ${detail}`}
      onPress={onOpen}
      style={({ pressed }) => ({
        flexGrow: 1,
        flexBasis: compact ? "100%" : 195,
        minWidth: 0,
        gap: 6,
        padding: compact ? 12 : 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: pressed ? colors.surface2 : colors.surface1,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Icon name={meta.icon} size={16} color={colors.foregroundMuted} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{meta.title}</Text>
          {compact ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{detail}</Text> : null}
        </View>
        {compact ? <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>{size}</Text> : null}
        <Icon name="ChevronRight" size={15} color={colors.foregroundMuted} />
      </View>
      {!compact ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: 8 }}>
            <Text style={{ color: colors.foreground, fontSize: 20, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
              {size}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{detail}</Text>
          </View>
          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16 }}>
            {top.length > 0 ? top.map((item) => item.title).join(" · ") : meta.description}
          </Text>
        </>
      ) : null}
    </Pressable>
  );
}

function RiskRow({
  label,
  bytes,
  totalBytes,
  items,
  risk,
  colors,
  stacked,
}: {
  label: string;
  bytes: number;
  totalBytes: number;
  items: readonly Artifact[];
  risk: Artifact["risk"];
  colors: Colors;
  stacked: boolean;
}) {
  const matches = items.filter((item) => item.risk === risk);
  const measured = matches.length === 0 || matches.some((item) => item.bytesKnown);
  const share = totalBytes > 0 ? 100 * bytes / totalBytes : 0;
  const color = riskColor(risk, colors);
  const meter = (
    <View style={{ flex: stacked ? undefined : 1, height: 5, borderRadius: 3, backgroundColor: colors.surface2 }}>
      <View style={{ width: `${share}%`, height: 5, borderRadius: 3, backgroundColor: color }} />
    </View>
  );
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
        <Text style={{ color: colors.foreground, fontSize: 12.5, flexBasis: stacked ? undefined : 108, flexShrink: 1 }}>
          {label}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"], minWidth: 18 }}>
          {stacked ? `(${matches.length})` : matches.length}
        </Text>
        {stacked ? null : meter}
        <Text style={{ color: colors.foreground, fontSize: 12.5, minWidth: 70, marginLeft: "auto", textAlign: "right", fontVariant: ["tabular-nums"] }}>
          {measured ? formatBytes(bytes) : "—"}
        </Text>
      </View>
      {stacked ? meter : null}
    </View>
  );
}

const DISK_REFRESH_MS = 60_000;

function DiskMeter({ colors, token, cleaning }: { colors: Colors; token: string; cleaning: boolean }) {
  const readDisk = useRpc(diskUsageRpc);
  const [disk, setDisk] = useState<DiskUsage | null>();

  useEffect(() => {
    if (cleaning) return;
    let active = true;
    async function refresh() {
      const result = await readDisk({}).catch(() => null);
      if (!active) return;
      setDisk(result);
      timer = setTimeout(refresh, DISK_REFRESH_MS);
    }
    // Opening the screen can replace the scan token in the same render cycle.
    let timer = setTimeout(refresh, 0);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [readDisk, token, cleaning]);

  const usedPercent = disk ? 100 * disk.usedBytes / disk.totalBytes : 0;
  const reserved = disk ? disk.totalBytes - disk.usedBytes - disk.availableBytes : 0;
  const low = disk && isLowSpace(disk);
  const color = low ? colors.statusWarning : colors.foregroundMuted;
  const caption = { color: colors.foregroundMuted, fontSize: 12 } as const;

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
        <Icon name="HardDrive" size={16} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>Paseo drive</Text>
        {low ? <Text style={{ color, fontSize: 12, fontWeight: "600" }}>Low space</Text> : null}
      </View>
      {disk ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", columnGap: 6 }}>
            <Text style={{ fontSize: 28, fontWeight: "700", color: colors.foreground, fontVariant: ["tabular-nums"] }}>
              {formatBytes(disk.availableBytes)}
            </Text>
            <Text style={caption}>available</Text>
            <Text style={{ ...caption, marginLeft: "auto" }}>{Math.round(usedPercent)}% used</Text>
          </View>
          <View
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel="Disk space used"
            aria-valuemin={0}
            aria-valuenow={Math.round(usedPercent)}
            aria-valuemax={100}
            style={{ flexDirection: "row", height: 9, overflow: "hidden", borderRadius: 5, backgroundColor: colors.surface2 }}
          >
            <View style={{ width: `${usedPercent}%`, backgroundColor: color }} />
            {reserved > 0 ? (
              <View style={{ width: `${100 * reserved / disk.totalBytes}%`, backgroundColor: colors.foregroundMuted, opacity: 0.5 }} />
            ) : null}
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 3 }}>
            <Text style={caption}>{formatBytes(disk.usedBytes)} used</Text>
            {reserved > 0 ? <Text style={caption}>·  {formatBytes(reserved)} reserved</Text> : null}
            <Text style={{ ...caption, marginLeft: "auto" }}>{formatBytes(disk.totalBytes)} total</Text>
          </View>
        </>
      ) : (
        <Text style={caption}>{disk === null ? "Disk usage unavailable" : "Reading disk usage…"}</Text>
      )}
    </View>
  );
}

const FontScale = createContext(1);
function Text({ style, ...props }: TextProps) {
  const scale = useContext(FontScale);
  const { fontSize, lineHeight } = StyleSheet.flatten(style) ?? {};
  return <NativeText {...props} style={[style, fontSize ? { fontSize: fontSize * scale } : null,
    lineHeight ? { lineHeight: lineHeight * scale } : null]} />;
}

export function CleanerScreen(props: PluginScreenProps) {
  const theme = props.theme as PluginScreenProps["theme"] & { fontSize?: { base: number } };
  return <FontScale.Provider value={(theme.fontSize?.base ?? 14) / 14}>
    <CleanerContent {...props} />
  </FontScale.Provider>;
}

function CleanerContent({ theme, layout, host }: PluginScreenProps) {
  const colors = theme.colors;
  const compact = layout.compact;
  const fontScale = useContext(FontScale);
  const stackRiskBars = compact || fontScale > 1.15;
  const toast = useToast();

  const scanRpcFn = useRpc(scanRpc);
  const cachesRpcFn = useRpc(cachesRpc);
  const largeFilesRpcFn = useRpc(largeFilesRpc);
  const measureRpcFn = useRpc(measureRpc);
  const cleanItemRpcFn = useRpc(cleanItemRpc);

  useEffect(() => {
    configure({
      scan: scanRpcFn,
      caches: cachesRpcFn,
      largeFiles: largeFilesRpcFn,
      measure: measureRpcFn,
      cleanItem: cleanItemRpcFn,
    });
    ensureHost(host.id);
    const state = getSnapshot();
    if (!state.scan && !state.busy) void startScan("deep");
  }, [host.id, scanRpcFn, cachesRpcFn, largeFilesRpcFn, measureRpcFn, cleanItemRpcFn]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const { scan, selected, busy, phase, progress, error, failures, lastRun, lastTitles } = snapshot;

  const [tab, setTab] = useState<TabId>("overview");
  const [category, setCategory] = useState<CategoryId>("all");
  const [risk, setRisk] = useState<RiskId>("all");
  const [query, setQuery] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [detailItem, setDetailItem] = useState<Artifact | null>(null);
  const previousBusy = useRef<"quick" | "deep" | "clean" | null>(null);

  useEffect(() => {
    if (previousBusy.current === "clean" && busy === null && lastRun) {
      const failed = lastRun.results.filter((entry) => !entry.ok);
      const trashNote =
        lastRun.trashedBytes > 0 ? ` · ${formatBytes(lastRun.trashedBytes)} moved to the Trash` : "";
      if (failed.length === 0) {
        toast.show(
          lastRun.freedBytes > 0 || lastRun.trashedBytes > 0
            ? `Freed ${formatBytes(lastRun.freedBytes)}${trashNote}`
            : "Cleanup finished",
          { variant: "success" },
        );
      } else if (failed.length === lastRun.results.length) {
        toast.error("Nothing could be removed");
      } else {
        toast.show(
          `Removed ${lastRun.results.length - failed.length}, ${failed.length} failed`,
          { variant: "warning" },
        );
      }
    }
    previousBusy.current = busy;
  }, [busy, lastRun, toast]);

  const runQuick = useCallback(() => {
    setTab("overview");
    void startScan("quick");
  }, []);

  const runDeep = useCallback(() => {
    setTab("overview");
    void startScan("deep");
  }, []);

  const runClean = useCallback(() => {
    setConfirmOpen(false);
    setTab("operations");
    void cleanSelected();
  }, []);

  const items = useMemo(() => (scan ? scan.groups.flatMap((group) => group.items) : []), [scan]);
  const selectedItems = useMemo(() => items.filter((item) => selected.has(item.id)), [items, selected]);
  const { selectedBytes, immediateBytes, trashBytes, unknownCount } = useMemo(
    () => estimateSelection(selectedItems),
    [selectedItems],
  );
  const selectedSize = selectedBytes === null ? "—" : formatBytes(selectedBytes);
  const destructiveItems = useMemo(
    () => selectedItems.filter((item) => item.risk === "destructive"),
    [selectedItems],
  );
  const reviewItems = useMemo(
    () => selectedItems.filter((item) => item.risk === "review"),
    [selectedItems],
  );

  const filteredGroups = useMemo(() => {
    if (!scan) return [];
    return scan.groups
      .filter((group) => category === "all" || group.category === category)
      .map((group) => {
        const visible = group.items.filter(
          (item) => (risk === "all" || item.risk === risk) && matchesQuery(item, query),
        );
        return {
          ...group,
          items: visible,
          bytes: visible.reduce((sum, item) => sum + (item.bytesKnown ? item.bytes : 0), 0),
        };
      })
      .filter((group) => group.items.length > 0);
  }, [scan, category, risk, query]);

  const visibleCount = filteredGroups.reduce((sum, group) => sum + group.items.length, 0);

  const card = {
    backgroundColor: colors.surface1,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 14,
  } as const;

  const categoryGroups = useMemo(() => {
    const map: Record<Exclude<CategoryId, "all">, CleanupGroup[]> = {
      paseo: [],
      caches: [],
      "large-files": [],
    };
    for (const group of scan?.groups ?? []) map[group.category].push(group);
    return map;
  }, [scan]);

  const openCategory = useCallback((next: CategoryId) => {
    setCategory(next);
    setRisk("all");
    setQuery("");
    setTab("findings");
  }, []);

  const hasMeasurements = items.length === 0 || items.some((item) => item.bytesKnown);
  const scanLabel = scan
    ? `${scan.mode === "deep" ? "Deep" : "Quick"} scan · ${formatWhen(isoToMs(scan.scannedAt) ?? Date.now())}`
    : "Not scanned yet";
  const phaseLabels = {
    quick: "Reading Paseo state…",
    filesAndCaches: "Scanning caches and large files…",
    caches: "Scanning caches…",
    large: "Scanning large files…",
    measure: "Measuring sizes…",
    clean: "Cleaning…",
  };
  const phaseLabel = progress
    ? `${progress.label} · ${progress.current}/${progress.total}`
    : phase && phaseLabels[phase];
  const categoryStatus = (part: "caches" | "large") => {
    if (scan?.mode === "quick") return "unchecked";
    if (phase === "filesAndCaches" || phase === part) return "pending";
    return "ready";
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: compact ? 14 : 24,
          paddingBottom: 32,
          gap: 14,
          maxWidth: 900,
          width: "100%",
          alignSelf: "center",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          <View style={{ flexGrow: 1, flexBasis: 260, minWidth: 0, gap: 4 }}>
            <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: compact ? 22 : 25, fontWeight: "700" }}>
              Machine Cleaner
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Icon name="Monitor" size={14} color={colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
                {host.label}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>·</Text>
              <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
                {phaseLabel ?? scanLabel}
              </Text>
              {scan?.partial && !busy ? (
                <Text style={{ color: colors.statusWarning, fontSize: 12 }}>· Partial scan</Text>
              ) : null}
            </View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label="Quick scan"
              icon="RefreshCw"
              variant="ghost"
              onPress={runQuick}
              busy={busy === "quick"}
              disabled={busy !== null}
              colors={colors}
              compact
            />
            <ActionButton
              label="Deep scan"
              icon="Search"
              variant="secondary"
              onPress={runDeep}
              busy={busy === "deep"}
              disabled={busy !== null}
              colors={colors}
              compact
            />
          </View>
        </View>

        <View style={{ ...card, flexDirection: compact ? "column" : "row", padding: compact ? 14 : 18, gap: compact ? 14 : 22 }}>
          <View style={compact ? undefined : { flex: 1.55 }}>
            <DiskMeter key={host.id} colors={colors} token={snapshot.token} cleaning={busy === "clean"} />
          </View>
          <View style={{ backgroundColor: colors.border, ...(compact ? { height: 1 } : { width: 1 }) }} />
          <View style={{ flex: compact ? undefined : 1, gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
              <Icon name="ListChecks" size={16} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
                Selected for cleanup
              </Text>
            </View>
            <Text style={{ color: colors.foreground, fontSize: 28, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
              {scan ? selectedSize : "—"}
            </Text>
            {selectedItems.length > 0 && (immediateBytes !== null || trashBytes > 0) ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 14, rowGap: 3 }}>
                {immediateBytes !== null ? (
                  <Text style={{ color: colors.foreground, fontSize: 12 }}>
                    {immediateBytes > 0 ? "Up to " : ""}{formatBytes(immediateBytes)} freed now
                  </Text>
                ) : null}
                {trashBytes > 0 ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                    {formatBytes(trashBytes)} to Trash
                  </Text>
                ) : null}
              </View>
            ) : null}
            {scan ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: "auto" }}>
                {selectedItems.length} of {items.length} items
                {hasMeasurements ? ` · ${formatBytes(scan.totalBytes)} found` : ""}
                {unknownCount > 0 ? ` · ${unknownCount} unmeasured` : ""}
              </Text>
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{busy ? "Waiting for results…" : "No results"}</Text>
            )}
          </View>
        </View>

        <Segmented<TabId>
          value={tab}
          options={TAB_OPTIONS}
          onChange={setTab}
          colors={colors}
          label="Machine Cleaner sections"
        />

        {error ? (
          <View style={{ ...card, padding: 12, borderColor: colors.statusDanger, gap: 6 }}>
            <Text style={{ color: colors.statusDanger, fontSize: 12.5 }}>{error}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss error"
              onPress={dismissError}
              style={({ pressed }) => ({ alignSelf: "flex-start", opacity: pressed ? 0.6 : 1 })}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 11.5, fontWeight: "600" }}>Dismiss</Text>
            </Pressable>
          </View>
        ) : null}

        {!scan && busy ? (
          <View style={{ ...card, padding: 32, alignItems: "center", gap: 12 }}>
            <ActivityIndicator color={colors.accent} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
              Reading worktrees, workspaces, plugins and logs…
            </Text>
          </View>
        ) : null}

        {tab === "overview" && scan ? (
          <>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
              <CategoryCard
                id="paseo"
                compact={compact}
                groups={categoryGroups.paseo}
                status="ready"
                colors={colors}
                onOpen={() => openCategory("paseo")}
              />
              <CategoryCard
                id="caches"
                compact={compact}
                groups={categoryGroups.caches}
                status={categoryStatus("caches")}
                colors={colors}
                onOpen={() => openCategory("caches")}
              />
              <CategoryCard
                id="large-files"
                compact={compact}
                groups={categoryGroups["large-files"]}
                status={categoryStatus("large")}
                colors={colors}
                onOpen={() => openCategory("large-files")}
              />
            </View>

            <View style={{ ...card, padding: compact ? 14 : 18, gap: 10 }}>
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>Risk breakdown</Text>
              <RiskRow
                label="Safe to remove"
                stacked={stackRiskBars}
                bytes={scan.summary.safeBytes}
                totalBytes={scan.totalBytes}
                items={items}
                risk="safe"
                colors={colors}
              />
              <RiskRow
                label="Review first"
                stacked={stackRiskBars}
                bytes={scan.summary.reviewBytes}
                totalBytes={scan.totalBytes}
                items={items}
                risk="review"
                colors={colors}
              />
              <RiskRow
                label="Data can be lost"
                stacked={stackRiskBars}
                bytes={scan.summary.destructiveBytes}
                totalBytes={scan.totalBytes}
                items={items}
                risk="destructive"
                colors={colors}
              />
            </View>

            {scan.warnings.length > 0 ? (
              <View style={{ ...card, padding: 12, backgroundColor: colors.surface2, gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                  <Icon name="Info" size={15} color={colors.statusWarning} />
                  <Text style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                    Scan notes
                  </Text>
                </View>
                {scan.warnings.map((warning: string, index: number) => (
                  <Text key={`${index}:${warning}`} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
                    {warning}
                  </Text>
                ))}
              </View>
            ) : null}

            {scan.mode === "quick" ? (
              <View style={{ ...card, padding: 14, gap: 8 }}>
                <Text style={{ color: colors.foreground, fontSize: 13.5, fontWeight: "600" }}>
                  Not checked yet
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
                  A deep scan measures npm, pnpm, Bun, pip, uv, Cargo, Go, Xcode and other caches, then ranks
                  large files under the configured roots.
                </Text>
                <ActionButton
                  label="Run deep scan"
                  icon="Search"
                  variant="primary"
                  onPress={() => void runDeep()}
                  busy={busy === "deep"}
                  disabled={busy !== null}
                  colors={colors}
                  compact={compact}
                />
              </View>
            ) : null}
          </>
        ) : null}

        {tab === "findings" && scan ? (
          <>
            <View style={{ ...card, padding: 12, gap: 10 }}>
              <Segmented<CategoryId>
                value={category}
                options={CATEGORY_OPTIONS}
                onChange={setCategory}
                colors={colors}
                label="Filter by category"
              />
              <Segmented<RiskId>
                value={risk}
                options={RISK_OPTIONS}
                onChange={setRisk}
                colors={colors}
                label="Filter by risk"
              />
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 7,
                  paddingHorizontal: 9,
                  minHeight: 32,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                <Icon name="Search" size={14} color={colors.foregroundMuted} />
                <TextInput
                  accessibilityLabel="Search findings"
                  placeholder="Search by name or path"
                  placeholderTextColor={colors.foregroundMuted}
                  value={query}
                  onChangeText={setQuery}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={{ flex: 1, minWidth: 0, padding: 0, color: colors.foreground, fontSize: 13 }}
                />
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
                {visibleCount} item{visibleCount === 1 ? "" : "s"} in this view
              </Text>
            </View>

            {filteredGroups.map((group) => (
              <GroupCard
                key={group.id}
                group={group}
                selected={selected}
                onToggleItem={toggleItem}
                onToggleGroup={toggleGroup}
                onShowDetails={setDetailItem}
                colors={colors}
                compact={compact}
              />
            ))}

            {filteredGroups.length === 0 ? (
              <View style={{ ...card, padding: 28, alignItems: "center", gap: 8 }}>
                <Icon name="Sparkles" size={24} color={colors.statusSuccess} />
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
                  Nothing in this view
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
                  Change the filters or run a deep scan to look further.
                </Text>
                {scan.mode === "quick" && (category === "caches" || category === "large-files") ? (
                  <ActionButton
                    label="Run deep scan"
                    icon="Search"
                    variant="primary"
                    onPress={() => void runDeep()}
                    busy={busy === "deep"}
                    disabled={busy !== null}
                    colors={colors}
                    compact={compact}
                  />
                ) : null}
              </View>
            ) : null}
          </>
        ) : null}

        {tab === "operations" && scan ? (
          <>
            <View style={{ ...card, padding: compact ? 14 : 18, gap: 8 }}>
              <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>Last scan</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {scan.mode === "deep" ? "Deep" : "Quick"} scan ·{" "}
                {formatWhen(isoToMs(scan.scannedAt) ?? Date.now())} ·{" "}
                {Math.round(scan.durationMs / 100) / 10}s
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>Paseo home: {scan.home}</Text>
              {scan.worktreesRoot ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
                  Worktrees: {scan.worktreesRoot}
                </Text>
              ) : null}
              {scan.scannedRoots.length > 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
                  Large-file roots: {scan.scannedRoots.join(", ")}
                </Text>
              ) : null}
              {scan.warnings.map((warning: string, index: number) => (
                <Text key={`${index}:${warning}`} style={{ color: colors.statusWarning, fontSize: 11.5, lineHeight: 16 }}>
                  {warning}
                </Text>
              ))}
            </View>

            {lastRun ? (
              <View style={{ ...card, padding: compact ? 14 : 18, gap: 8 }}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
                  Last cleanup · freed {formatBytes(lastRun.freedBytes)}
                  {lastRun.trashedBytes > 0
                    ? ` · ${formatBytes(lastRun.trashedBytes)} in the Trash (empty it to free the space)`
                    : ""}
                </Text>
                {lastRun.results.map((entry, index) => {
                  const title = lastTitles[entry.id] ?? items.find((item) => item.id === entry.id)?.title ?? entry.id;
                  return (
                    <View key={`${entry.id}:${index}`} style={{ gap: 2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                        <Icon
                          name={entry.ok ? "Check" : "X"}
                          size={13}
                          color={entry.ok ? colors.statusSuccess : colors.statusDanger}
                        />
                        <Text style={{ color: colors.foreground, fontSize: 12.5, flex: 1 }}>{title}</Text>
                        <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>
                          {entry.ok ? `${formatBytes(entry.bytes)}${entry.trashed ? " · in Trash" : ""}` : "skipped"}
                        </Text>
                      </View>
                      {entry.message ? (
                        <Text style={{ color: colors.statusDanger, fontSize: 11, lineHeight: 15, marginLeft: 20 }}>
                          {entry.message}
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            {failures.length > 0 ? (
              <View style={{ ...card, padding: 14, gap: 6 }}>
                <Text style={{ color: colors.statusWarning, fontSize: 13, fontWeight: "600" }}>
                  {failures.length} item{failures.length === 1 ? "" : "s"} could not be removed
                </Text>
                {failures.map((failure: string) => (
                  <Text key={failure} style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
                    {failure}
                  </Text>
                ))}
              </View>
            ) : null}

            <View style={{ ...card, padding: 14, gap: 6 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>Safety</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
                The plan is short-lived: each item is re-checked right before deletion, a changed risk or Git
                refusal skips it, and broken workspaces are archived without touching files.
              </Text>
            </View>
          </>
        ) : null}
        {tab === "overview" ? (
          <View style={{ alignSelf: "flex-start" }}>
            <ExternalLink
              href="https://github.com/dutchakdev/paseo-plugin-machine-cleaner"
              accessibilityLabel="Star Machine Cleaner on GitHub"
              onError={() => toast.error("Could not open GitHub")}
            >
              <Text style={{ color: colors.accent, fontSize: 13, textDecorationLine: "underline" }}>
                Star Machine Cleaner on GitHub
              </Text>
            </ExternalLink>
          </View>
        ) : null}
      </ScrollView>

      {tab === "findings" && selectedItems.length > 0 ? (
        <View
          style={{
            borderTopWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            paddingHorizontal: compact ? 14 : 24,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {selectedItems.length} selected · {selectedSize}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {destructiveItems.length} risky · {reviewItems.length} to review
            </Text>
          </View>
          <ActionButton
            label="Review & clean"
            icon="Trash2"
            variant="primary"
            onPress={() => setConfirmOpen(true)}
            disabled={busy !== null}
            busy={busy === "clean"}
            colors={colors}
            compact={compact}
          />
        </View>
      ) : null}

      <Modal
        open={detailItem !== null}
        onOpenChange={(open) => {
          if (!open) setDetailItem(null);
        }}
        title={detailItem?.title ?? "Item"}
        icon={
          detailItem ? (
            <Icon
              name={detailItem.risk === "destructive" ? "AlertTriangle" : "Info"}
              size={18}
              color={riskColor(detailItem.risk, colors)}
            />
          ) : null
        }
      >
        <Modal.Content>
          {detailItem ? (
            <View style={{ gap: 12 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 4,
                    backgroundColor: riskColor(detailItem.risk, colors),
                  }}
                />
                <Text style={{ color: riskColor(detailItem.risk, colors), fontSize: 13, fontWeight: "600" }}>
                  {detailItem.risk === "destructive"
                    ? "Destructive — data can be lost"
                    : detailItem.risk === "review"
                      ? "Review before removing"
                      : "Safe to remove"}
                </Text>
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, lineHeight: 18 }}>
                {detailItem.detail}
              </Text>
              <View style={{ gap: 6 }}>
                {detailItem.facts.map((fact, index) => (
                  <View
                    key={`${fact.label}:${index}`}
                    style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{fact.label}</Text>
                    <Text
                      style={{
                        color: fact.tone === "default" ? colors.foreground : factColor(fact, colors),
                        fontSize: 12,
                        fontWeight: "500",
                        flexShrink: 1,
                        textAlign: "right",
                      }}
                    >
                      {fact.value}
                    </Text>
                  </View>
                ))}
              </View>
              {detailItem.path ? (
                <View style={{ gap: 3 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>PATH</Text>
                  <Text selectable style={{ color: colors.foreground, fontSize: 11.5, lineHeight: 16 }}>
                    {detailItem.path}
                  </Text>
                </View>
              ) : null}
              {detailItem.meta.dirtyFiles && detailItem.meta.dirtyFiles !== "0" ? (
                <Text style={{ color: colors.statusDanger, fontSize: 12.5, lineHeight: 18 }}>
                  {detailItem.meta.dirtyFiles} uncommitted file
                  {detailItem.meta.dirtyFiles === "1" ? "" : "s"} will be deleted with this folder.
                </Text>
              ) : null}
              {detailItem.meta.commitsAhead && detailItem.meta.commitsAhead !== "0" ? (
                <Text style={{ color: colors.statusWarning, fontSize: 12.5, lineHeight: 18 }}>
                  {detailItem.meta.commitsAhead} commit
                  {detailItem.meta.commitsAhead === "1" ? " is" : "s are"} only in this branch. The branch
                  itself stays.
                </Text>
              ) : null}
              {detailItem.meta.unreachableCommits && detailItem.meta.unreachableCommits !== "0" ? (
                <Text style={{ color: colors.statusDanger, fontSize: 12.5, lineHeight: 18 }}>
                  {detailItem.meta.unreachableCommits} commit
                  {detailItem.meta.unreachableCommits === "1" ? " is" : "s are"} on a detached HEAD that no
                  branch, tag or remote reaches. Removing the worktree leaves{" "}
                  {detailItem.meta.unreachableCommits === "1" ? "it" : "them"} only in the reflog.
                </Text>
              ) : null}
              {detailItem.meta.ignoredFiles && detailItem.meta.ignoredFiles !== "0" ? (
                <Text style={{ color: colors.statusWarning, fontSize: 12.5, lineHeight: 18 }}>
                  {detailItem.meta.ignoredFiles} ignored file
                  {detailItem.meta.ignoredFiles === "1" ? "" : "s"} that are not build output (such as .env)
                  will be deleted with this folder.
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <ActionButton
                  label="Close"
                  variant="secondary"
                  onPress={() => setDetailItem(null)}
                  colors={colors}
                  compact
                />
                <ActionButton
                  label={selected.has(detailItem.id) ? "Deselect" : "Select"}
                  icon={selected.has(detailItem.id) ? "X" : "Check"}
                  variant="primary"
                  onPress={() => {
                    toggleItem(detailItem.id);
                    setDetailItem(null);
                  }}
                  colors={colors}
                  compact
                />
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      <Modal
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Clean up machine"
        icon={<Icon name="AlertTriangle" size={18} color={colors.statusWarning} />}
      >
        <Modal.Content>
          <Text style={{ color: colors.foreground, fontSize: 14, lineHeight: 20 }}>
            Clean {selectedItems.length} item{selectedItems.length === 1 ? "" : "s"}?
            {immediateBytes !== null ? (
              `\nEstimated space freed now${unknownCount > 0 ? " (measured items only)" : ""}: ${immediateBytes > 0 ? "up to " : ""}${formatBytes(immediateBytes)}.`
            ) : ""}
            {trashBytes > 0 ? `\nMoved to Trash: ${formatBytes(trashBytes)}.` : ""}
            {unknownCount > 0 ? `\nSize unknown for ${unknownCount} selected item${unknownCount === 1 ? "" : "s"}.` : ""}
          </Text>
          {selectedItems.some((item) => item.meta.sharedWithProjects === "1") ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, lineHeight: 18 }}>
              The pnpm and Bun caches share files with projects&apos; node_modules. Space those projects still
              use is not freed, so the real gain can be much smaller.
            </Text>
          ) : null}
          {destructiveItems.length > 0 ? (
            <Text style={{ color: colors.statusDanger, fontSize: 13, lineHeight: 19 }}>
              {destructiveItems.length} selected item{destructiveItems.length === 1 ? " can" : "s can"} lose
              data: uncommitted files or a large file.
            </Text>
          ) : null}
          {selectedItems.some((item) => item.kind === "large-file") ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, lineHeight: 18 }}>
              Large files go to the Trash, so you can put them back. Their space is freed when you empty the
              Trash.
            </Text>
          ) : null}
          {reviewItems.length > 0 ? (
            <Text style={{ color: colors.statusWarning, fontSize: 13, lineHeight: 19 }}>
              {reviewItems.length} item{reviewItems.length === 1 ? "" : "s"} need{reviewItems.length === 1 ? "s" : ""}{" "}
              a manual look (unmerged commits or detached plugin state).
            </Text>
          ) : null}
          <View style={{ gap: 4 }}>
            {scan?.groups
              .map((group) => ({ group, chosen: group.items.filter((item) => selected.has(item.id)) }))
              .filter((entry) => entry.chosen.length > 0)
              .map(({ group, chosen }) => {
                const { selectedBytes: bytes } = estimateSelection(chosen);
                return (
                  <Text key={group.id} style={{ color: colors.foregroundMuted, fontSize: 12.5 }}>
                    {group.title}: {chosen.length} · {bytes === null ? "—" : formatBytes(bytes)}
                  </Text>
                );
              })}
          </View>
          {selectedItems
            .filter((item) => item.meta.dirtyFiles && item.meta.dirtyFiles !== "0")
            .slice(0, 5)
            .map((item) => (
              <Text key={item.id} style={{ color: colors.statusDanger, fontSize: 11.5, lineHeight: 16 }}>
                {item.title}: {item.meta.dirtyFiles} uncommitted file
                {item.meta.dirtyFiles === "1" ? "" : "s"}
              </Text>
            ))}
          {selectedItems
            .filter((item) => item.meta.unreachableCommits && item.meta.unreachableCommits !== "0")
            .slice(0, 5)
            .map((item) => (
              <Text key={`${item.id}:unreachable`} style={{ color: colors.statusDanger, fontSize: 11.5, lineHeight: 16 }}>
                {item.title}: {item.meta.unreachableCommits} commit
                {item.meta.unreachableCommits === "1" ? "" : "s"} on no branch
              </Text>
            ))}
          {selectedItems
            .filter((item) => item.meta.ignoredFiles && item.meta.ignoredFiles !== "0")
            .slice(0, 5)
            .map((item) => (
              <Text key={`${item.id}:ignored`} style={{ color: colors.statusWarning, fontSize: 11.5, lineHeight: 16 }}>
                {item.title}: {item.meta.ignoredFiles} ignored file
                {item.meta.ignoredFiles === "1" ? "" : "s"} (not build output)
              </Text>
            ))}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            Branches are deleted only with git's merged check. Broken workspaces are archived through the Paseo
            SDK. A state change since the scan skips the item.
          </Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <ActionButton
              label="Cancel"
              variant="secondary"
              onPress={() => setConfirmOpen(false)}
              colors={colors}
              compact
            />
            <ActionButton
              label="Clean"
              icon="Trash2"
              variant="danger"
              onPress={() => void runClean()}
              colors={colors}
              compact
            />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
