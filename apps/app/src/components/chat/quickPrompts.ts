import {
  Sparkles,
  Eye,
  MessageCircle,
  CalendarPlus,
  type IconComponent,
} from "@/components/ui/icons";

export type QuickPrompt = {
  id: "people" | "radar" | "think" | "schedule";
  label: string;
  /** One line under the label saying what comes back. */
  hint: string;
  send: string;
  icon: IconComponent;
  tone: "amber" | "blue" | "green" | "pink";
};

export const QUICK_PROMPTS: QuickPrompt[] = [
  {
    id: "people",
    label: "Find people to meet",
    hint: "Who is worth an intro this week",
    send: "Show me who's worth meeting.",
    icon: Sparkles,
    tone: "amber",
  },
  {
    id: "radar",
    label: "What's on my radar",
    hint: "Your meetings, open threads and to-dos",
    send: "What's on your radar today?",
    icon: Eye,
    tone: "blue",
  },
  {
    id: "think",
    label: "Think out loud",
    hint: "Talk a decision through with it",
    send: "I want to think out loud about something.",
    icon: MessageCircle,
    tone: "green",
  },
  {
    id: "schedule",
    label: "Schedule a meeting",
    hint: "It offers times and asks before booking",
    send: "Help me schedule a meeting with one of my contacts.",
    icon: CalendarPlus,
    tone: "pink",
  },
];
