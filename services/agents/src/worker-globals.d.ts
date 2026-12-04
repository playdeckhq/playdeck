// Types `ctx.exports`: AgentComputer hands its container `ctx.exports.Outbound` and `ctx.exports.DirectoryBackupGateway`
// (workers-types, Cloudflare.GlobalProps). A global script file, so it merges with the runtime's declarations.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index");
    durableNamespaces: "AgentBody" | "AgentComputer" | "AgentBrowser" | "AgentChannels";
  }
}
