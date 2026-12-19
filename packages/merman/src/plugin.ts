import { Plugin } from "@openplan/plugin/tui"
import { createMermaidCodeBlockRenderer } from "./markdown.js"
import { resolveOpenPlanDiagramPalette } from "./palette.js"

export default Plugin.define({
  id: "openplan.merman",
  setup(context) {
    context.markdown.registerCodeBlockRenderer(
      "mermaid",
      createMermaidCodeBlockRenderer(context.renderer, () => ({
        colors: resolveOpenPlanDiagramPalette(context.theme, context.themeMode),
      })),
    )
  },
})
