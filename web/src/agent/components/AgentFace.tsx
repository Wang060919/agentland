import { avatarSrc, useProfile } from "../lib/profile";

/** The agent's look: the owner's photo-made avatar, or the default Dotti art. */
export function AgentFace({ className = "" }: { className?: string }) {
  const p = useProfile();
  return <img src={avatarSrc(p)} alt={p.name} className={`object-contain ${p.avatar ? "" : "[image-rendering:pixelated]"} ${className}`} />;
}
