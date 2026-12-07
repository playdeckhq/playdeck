import { Sparkles } from "@/components/ui/icons";
import { Avatar } from "@/components/ui";
import { whenOf } from "@/lib/when";

/** The agent's face beside what it says, or its mark while it has no face of its own. */
export function AgentFace({ src }: { src: string | null }) {
  if (!src) {
    return (
      <span className="msg-persona-face is-mark" aria-hidden="true">
        <Sparkles size={18} />
      </span>
    );
  }
  return (
    <span className="msg-persona-face">
      <Avatar size="sm" src={src} name="Your agent" />
    </span>
  );
}

/** Who said a line and, when it is on record, at what time. */
export function MsgWho({ name, at }: { name: string; at?: string }) {
  const when = whenOf(at);
  return (
    <p className="msg-who">
      {name}
      {at && when && <time dateTime={at}>{when}</time>}
    </p>
  );
}
