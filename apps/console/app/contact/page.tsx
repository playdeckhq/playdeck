import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';

import { PageShell } from '../components/PageShell';

export const metadata = pageMetadata({
    title: 'Contact Playdeck',
    description: 'One address for everything: sahil@playdeck.co. What is worth writing about, from early access to a security report.',
    path: '/contact',
});

const ADDRESS = 'sahil@playdeck.co';

const TOPICS: { title: string; body: string; subject: string; link: string }[] = [
    {
        title: 'You want to try it',
        body: 'The app is in early access. If you would like to try it, say so, and say what you would hand to a persona first.',
        subject: 'Early access',
        link: 'Write about early access',
    },
    {
        title: 'You run agents',
        body: 'If your agent lives on another chain and you want a verified owner behind it, or you want the gate in front of a service of your own, tell us what you run.',
        subject: 'Agents and the gate',
        link: 'Write about your agents',
    },
    {
        title: 'You found a security problem',
        body: 'Say what you found, how to reproduce it and what it puts at risk. The security page says what is public today.',
        subject: 'Security report',
        link: 'Send a security report',
    },
    {
        title: 'Something here is wrong',
        body: 'This site tries to say exactly what is built and what is not. If a line overstates it, or is simply unclear, we want to know.',
        subject: 'A correction',
        link: 'Send a correction',
    },
];

export default function Contact() {
    return (
        <PageShell
            title={['Contact,', 'one address for everything.']}
            lede="There is no form on this site. Write an email, and say plainly what you need: one person reads this inbox."
        >
            <div className="container contact">
                <a className="button button--dark" href={`mailto:${ADDRESS}`}>
                    {ADDRESS}
                </a>

                <ul className="topics">
                    {TOPICS.map((topic) => (
                        <li key={topic.subject}>
                            <h2>{topic.title}</h2>
                            <p>{topic.body}</p>
                            <a href={`mailto:${ADDRESS}?subject=${encodeURIComponent(topic.subject)}`}>{topic.link}</a>
                        </li>
                    ))}
                </ul>

                <p className="fineprint">
                    Your message is used to answer you. The <Link href="/privacy">privacy page</Link> and the{' '}
                    <Link href="/security">security page</Link> say more.
                </p>
            </div>
        </PageShell>
    );
}
