import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { CleanerScreen } from "./client/screen";
import { CleanerSettingsScreen } from "./client/settings";

export const SCREEN_ID = "cleaner";

function CleanerSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Eraser"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: "Machine Cleaner", Component: CleanerScreen });
  client.addSidebarHeaderItem({ id: "cleaner", title: "Machine Cleaner", Component: CleanerSidebarItem });
  client.addSettingsScreen({
    id: "cleaner-settings",
    title: "Machine Cleaner",
    icon: "Settings",
    Component: CleanerSettingsScreen,
  });
  client.addCommandCenterItem({
    id: "open-machine-cleaner",
    title: "Machine Cleaner",
    icon: "Eraser",
    keywords: ["cleanup", "disk", "worktree", "workspace", "branch", "plugin", "logs", "paseo"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: SCREEN_ID });
    },
  });
  return () => {};
}
