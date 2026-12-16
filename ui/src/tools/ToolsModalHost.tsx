import type { ToolsModalHostProps } from "../types";
import { CodeEditorModal } from "./CodeEditorModal";
import { HexEditorModal } from "./HexEditorModal";
import { MediaViewerModal } from "./MediaViewerModal";
import { NetworkModal } from "./NetworkModal";
import { SqliteViewerModal } from "./SqliteViewerModal";
import { TerminalModal } from "./TerminalModal";
import { WifiShareModal } from "./WifiShareModal";

export function ToolsModalHost(props: ToolsModalHostProps) {
  const {
    activeTool,
    rootMode,
    privilegeMode,
    onClose,
    onOpenVirtualPath,
    onSwitchToHex,
    onRefreshPanes,
    onNotify,
  } = props;

  if (!activeTool) {
    return null;
  }

  switch (activeTool.kind) {
    case "editor":
      return (
        <CodeEditorModal
          path={activeTool.path}
          onClose={onClose}
          onSwitchToHex={onSwitchToHex}
          onSaved={onRefreshPanes}
          onNotify={onNotify}
        />
      );
    case "hex":
      return (
        <HexEditorModal
          path={activeTool.path}
          onClose={onClose}
          onSaved={onRefreshPanes}
          onNotify={onNotify}
        />
      );
    case "viewer":
      return (
        <MediaViewerModal
          entry={activeTool.entry}
          onClose={onClose}
          onSwitchToHex={onSwitchToHex}
          onNotify={onNotify}
        />
      );
    case "sqlite":
      return (
        <SqliteViewerModal
          path={activeTool.path}
          onClose={onClose}
          onSwitchToHex={onSwitchToHex}
          onNotify={onNotify}
        />
      );
    case "network":
      return (
        <NetworkModal
          activePane={activeTool.activePane}
          defaultLocalDir={activeTool.activePanePath}
          onClose={onClose}
          onOpenVirtualPath={onOpenVirtualPath}
          onRefreshPanes={onRefreshPanes}
          onNotify={onNotify}
        />
      );
    case "wifi":
      return (
        <WifiShareModal
          currentDir={activeTool.currentDir}
          onClose={onClose}
          onNotify={onNotify}
        />
      );
    case "terminal":
      return (
        <TerminalModal
          currentDir={activeTool.currentDir}
          rootMode={rootMode}
          privilegeMode={privilegeMode}
          onClose={onClose}
          onNotify={onNotify}
        />
      );
  }
}

export default ToolsModalHost;
