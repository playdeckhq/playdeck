import { CalendarDays, Clock, FolderLock, ShieldCheck, UserRound, type IconComponent } from '@/app/components/icons';

interface Use {
    icon: IconComponent;
    name: string;
    text: string;
}

// The same uses, in the same words, as "Google data" in the privacy policy: Google checks that the two agree.
const USES: [Use, ...Use[]] = [
    { icon: UserRound, name: 'Your Google account', text: 'Your email address, name and picture, to show which account is connected and to sign you in if you choose Google.' },
    {
        icon: CalendarDays,
        name: 'Google Calendar events',
        text: 'Read on calendars you own, to tell you what is on your day and to avoid times that clash. An event is created only when you approve a meeting, or a rule you set allows it, and deleted only when you cancel a meeting it booked.',
    },
    { icon: Clock, name: 'Free and busy times', text: 'To find a time that suits a group. Others see when you are busy, never what your events are.' },
    { icon: FolderLock, name: 'Google Drive', text: 'Only files the app creates for you, such as a shared group brief. Not the rest of your Drive.' },
];

/** What the app does with each part of a Google account, for people deciding whether to connect it. */
export function GoogleData() {
    return (
        <div className="pn-google">
            <ul>
                {USES.map(({ icon: Icon, name, text }) => (
                    <li key={name}>
                        <Icon size={20} strokeWidth={2.2} aria-hidden="true" />
                        <div>
                            <b>{name}</b>
                            <span>{text}</span>
                        </div>
                    </li>
                ))}
            </ul>
            <p className="pn-google-never">
                <ShieldCheck size={18} strokeWidth={2.4} aria-hidden="true" />
                <span>
                    Never sold, never used for ads, never used to train AI models. Disconnect any time in the app, or at
                    myaccount.google.com/permissions. <a href="/privacy">Read the privacy policy</a>
                </span>
            </p>
        </div>
    );
}
