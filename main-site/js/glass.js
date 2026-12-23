// Liquid glass: what is glass here. js/liquid-glass.js draws the controls
// over the game's canvas; panels, windows, chat and the update bar lie over
// other DOM, so js/glass-page.js bends the real page for them.
//
// startGlass() also runs the Graphics buttons in Settings. Low is the plain
// frosted CSS glass.

import { createLiquidGlass } from "./liquid-glass.js";
import { startGlass, getQuality, onQuality } from "./glass-page.js";

export function initGlass(field) {
  startGlass({
    lens: [".overlay .modal", ".modal-backdrop .modal", ".chat-btn", ".chat-panel", ".update-notice"],
    shapes: false,
  });
  const glass = createLiquidGlass({
    source: () => field,
    layers: [
      {
        host: "body",
        z: 1,
        select: ".hud-right .glass-btn, .tray-tab, #typingDock .glass-btn, #typingDock .buffer, .vkeyboard, .replay-bar",
      },
    ],
    merge: [".tray"],
    maxDpr: 1.5,
    governor: true,
  });
  const follow = () => glass.setEnabled(getQuality() !== "low");
  onQuality(follow);
  follow();
  return glass;
}
