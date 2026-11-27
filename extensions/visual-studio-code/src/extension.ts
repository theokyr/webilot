import * as vscode from "vscode";
import { WebilotController } from "./controller.js";

export function activate(context: vscode.ExtensionContext): void {
  const controller = new WebilotController(context);
  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider("webilot.sidebar", controller),
    vscode.commands.registerCommand("webilot.open", () => controller.open()),
    vscode.commands.registerCommand("webilot.addLinesToContext", () =>
      controller.addEditorSelection(),
    ),
    vscode.commands.registerCommand(
      "webilot.addToContext",
      (uri?: vscode.Uri, uris?: vscode.Uri[]) => controller.addToContext(uri, uris),
    ),
    vscode.commands.registerCommand("webilot.attachSkill", (uri?: vscode.Uri) =>
      controller.attachSkillFile(uri),
    ),
    vscode.commands.registerCommand("webilot.pickSkills", () => controller.pickSkills()),
    vscode.commands.registerCommand("webilot.importSkill", () => controller.importSkill()),
    vscode.commands.registerCommand("webilot.openInEditor", () => controller.openInEditor()),
    vscode.commands.registerCommand("webilot.openInBrowser", () => controller.openInBrowser()),
    vscode.commands.registerCommand("webilot.pickSession", () => controller.pickSession()),
    vscode.commands.registerCommand("webilot.pickRepository", () => controller.pickRepository()),
    vscode.commands.registerCommand("webilot.importCopilotChat", () =>
      controller.importCopilotChat(),
    ),
  );
}

export function deactivate(): void {}
