import Link from "next/link";
import { ArrowRight, type IconComponent } from "@/components/ui/icons";

export type FirstStep = {
  href: string;
  icon: IconComponent;
  title: string;
  text: string;
  /** Opens in a new tab, for a page outside the app such as the public card. */
  outside?: boolean;
};

/**
 * The places a new owner can go from a page that has nothing on it yet. Each step is a link to a page that does
 * the thing, never a promise of something the app cannot do yet.
 */
export function FirstSteps({ steps, label = "Where to start" }: { steps: FirstStep[]; label?: string }) {
  return (
    <nav className="first-steps" aria-label={label}>
      <ol>
        {steps.map(({ href, icon: Icon, title, text, outside }) => (
          <li key={href}>
            <Link
              href={href}
              className="first-step"
              {...(outside ? { target: "_blank", rel: "noopener noreferrer" } : {})}
            >
              <span className="first-step-icon" aria-hidden="true">
                <Icon size={16} strokeWidth={1.9} />
              </span>
              <span className="first-step-words">
                <b>{title}</b>
                <small>{text}</small>
              </span>
              <ArrowRight className="first-step-go" size={15} aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ol>
    </nav>
  );
}
