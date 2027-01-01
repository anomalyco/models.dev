import { writeFile } from "node:fs/promises"
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "mark-pr-ready",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "mark-pr-ready",
        description: "Mark the current pull request as ready after completing a review with no actionable findings.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { codemode: false },
        async execute(_input, context) {
          if (context.agent !== "pr-reviewer") throw new Error("This tool is only available to the pr-reviewer agent")

          const readyFile = process.env.PR_REVIEW_READY_FILE
          if (!readyFile) throw new Error("PR_REVIEW_READY_FILE is not configured")

          await writeFile(readyFile, "")
          return { content: "Pull request marked ready." }
        },
      })
    })
  },
})
