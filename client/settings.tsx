import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { cleanerSettings, type CleanerSettings } from "../shared/settings";

type Colors = PluginSurfaceProps["theme"]["colors"];

interface Choice {
  value: number;
  label: string;
}

const logChoices: Choice[] = [
  { value: 1, label: "1 day" },
  { value: 3, label: "3 days" },
  { value: 7, label: "7 days" },
  { value: 14, label: "14 days" },
  { value: 30, label: "30 days" },
];

const backupChoices: Choice[] = [
  { value: 7, label: "7 days" },
  { value: 14, label: "14 days" },
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days" },
];

const graceChoices: Choice[] = [
  { value: 0, label: "None" },
  { value: 15, label: "15 min" },
  { value: 60, label: "1 hour" },
  { value: 240, label: "4 hours" },
];

const largeFileChoices: Choice[] = [
  { value: 250, label: "250 MB" },
  { value: 500, label: "500 MB" },
  { value: 1024, label: "1 GB" },
  { value: 2048, label: "2 GB" },
  { value: 5120, label: "5 GB" },
];

function Segmented({
  value,
  choices,
  onChange,
  colors,
  label,
  disabled,
}: {
  value: number;
  choices: readonly Choice[];
  onChange(value: number): void;
  colors: Colors;
  label: string;
  disabled: boolean;
}) {
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        gap: 2,
        padding: 3,
        borderRadius: 9,
        alignSelf: "flex-start",
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      {choices.map((choice) => {
        const active = choice.value === value;
        return (
          <Pressable
            key={choice.value}
            accessibilityRole="radio"
            accessibilityLabel={`${label}: ${choice.label}`}
            accessibilityState={{ checked: active, disabled }}
            disabled={disabled}
            onPress={() => onChange(choice.value)}
            style={({ pressed }) => ({
              height: 28,
              paddingHorizontal: 12,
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
              {choice.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function Section({
  title,
  hint,
  colors,
  children,
}: {
  title: string;
  hint: string;
  colors: Colors;
  children: ReactNode;
}) {
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{title}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 16 }}>{hint}</Text>
      {children}
    </View>
  );
}

function PathListEditor({
  label,
  hint,
  placeholder,
  value,
  saving,
  onSave,
}: {
  label: string;
  hint: string;
  placeholder: string;
  value: string;
  saving: boolean;
  onSave(value: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const dirty = draft !== value;
  return (
    <SettingsCard>
      <SettingsInput
        key={value}
        label={label}
        hint={hint}
        initialValue={draft}
        onChangeText={setDraft}
        disabled={saving}
        placeholder={placeholder}
      />
      <SettingsAction
        label={dirty ? "Changes not saved" : "Saved"}
        actionLabel="Save"
        disabled={!dirty || saving}
        onPress={() => onSave(draft)}
      />
    </SettingsCard>
  );
}

export function CleanerSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const colors = theme.colors;
  const settings = useSettings(cleanerSettings);

  if (settings.status !== "ready") {
    const invalid = settings.status === "invalid";
    return (
      <View style={{ padding: layout.compact ? 16 : 32, backgroundColor: colors.surface0, flex: 1 }}>
        {settings.status === "loading" ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>Loading cleaner settings…</Text>
        ) : (
          <SettingsCard>
            <SettingsAction
              label={settings.saveError ?? settings.error}
              actionLabel={invalid ? "Reset settings" : "Retry"}
              disabled={settings.saving}
              onPress={() => {
                void (invalid ? settings.reset() : settings.reload());
              }}
            />
          </SettingsCard>
        )}
      </View>
    );
  }

  const { values, revision, saving, saveError } = settings;
  const save = (patch: Partial<CleanerSettings>) => {
    void settings.save({ ...values, ...patch }, revision);
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 32,
        paddingBottom: 48,
        gap: 26,
        width: "100%",
        maxWidth: 720,
        alignSelf: "center",
      }}
    >
      <View style={{ gap: 4 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>Plugins / Machine Cleaner</Text>
        <Text
          accessibilityRole="header"
          style={{ color: colors.foreground, fontSize: 22, fontWeight: "600", letterSpacing: -0.22 }}
        >
          Cleanup thresholds
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, lineHeight: 17 }}>
          Used by every scan on this host. Safe items keep their defaults; nothing is removed without
          confirmation.
        </Text>
      </View>

      <Section
        title="Rotated daemon logs"
        hint="Paseo rotates daemon logs on start. Older files are diagnostic history only."
        colors={colors}
      >
        <Segmented
          label="Log retention"
          value={values.logDays}
          choices={logChoices}
          onChange={(logDays) => save({ logDays })}
          colors={colors}
          disabled={saving}
        />
      </Section>

      <Section
        title="Config backups"
        hint="config.json.bak* copies are made before settings changes. Keeps the recent ones."
        colors={colors}
      >
        <Segmented
          label="Backup retention"
          value={values.backupDays}
          choices={backupChoices}
          onChange={(backupDays) => save({ backupDays })}
          colors={colors}
          disabled={saving}
        />
      </Section>

      <Section
        title="Worktree grace period"
        hint="A worktree folder modified within this window is never offered, even when unreferenced."
        colors={colors}
      >
        <Segmented
          label="Worktree grace period"
          value={values.worktreeGraceMinutes}
          choices={graceChoices}
          onChange={(worktreeGraceMinutes) => save({ worktreeGraceMinutes })}
          colors={colors}
          disabled={saving}
        />
      </Section>

      <SettingsCard>
        <SettingsSwitch
          label="Scan plugin leftovers"
          hint="Compare plugins/ with the plugins config.json still registers, and find data left by removed plugins."
          value={values.scanPluginLeftovers}
          onValueChange={(scanPluginLeftovers) => save({ scanPluginLeftovers })}
          disabled={saving}
        />
        <SettingsSwitch
          label="Measure developer caches"
          hint="Deep scans size npm, pnpm, Bun, pip, uv, Cargo, Go, Xcode and other caches. Nothing is selected automatically."
          value={values.scanCaches}
          onValueChange={(scanCaches) => save({ scanCaches })}
          disabled={saving}
        />
      </SettingsCard>

      <Section
        title="Large files"
        hint="Deep scans rank individual files above this size. They are user data and are never selected automatically."
        colors={colors}
      >
        <Segmented
          label="Large-file threshold"
          value={values.largeFileThresholdMB}
          choices={largeFileChoices}
          onChange={(largeFileThresholdMB) => save({ largeFileThresholdMB })}
          colors={colors}
          disabled={saving}
        />
      </Section>

      <PathListEditor
        label="Large-file scan roots"
        hint="Comma- or newline-separated. `~` is expanded. Files below the threshold are ignored."
        placeholder="~/Downloads"
        value={values.largeFileRoots}
        saving={saving}
        onSave={(largeFileRoots) => save({ largeFileRoots })}
      />

      <PathListEditor
        label="Excluded paths"
        hint="No scan or cleanup will touch these paths or their parent folders. Use absolute paths or `~`."
        placeholder="~/Documents/taxes"
        value={values.excludedPaths}
        saving={saving}
        onSave={(excludedPaths) => save({ excludedPaths })}
      />

      <Section
        title="Safety"
        hint="Branches are deleted only with git's own merged check. Broken workspaces are archived through the Paseo SDK. Worktrees and plugin copies are deleted from disk, so review those groups by hand."
        colors={colors}
      >
        <View style={{ height: 0 }} />
      </Section>

      {saveError ? (
        <SettingsCard>
          <SettingsAction
            label={saveError}
            actionLabel="Reload settings"
            onPress={() => void settings.reload()}
          />
        </SettingsCard>
      ) : null}
    </ScrollView>
  );
}
