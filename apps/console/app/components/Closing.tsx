import Link from 'next/link';

interface ClosingProps {
    /** The two lines of the heading: the first plain, the second in the serif face. */
    title: [string, string];
    href: string;
    label: string;
}

/** The last thing on an inner page: one line and one way onward, as the home page ends. */
export function Closing({ title, href, label }: ClosingProps) {
    return (
        <section className="final">
            <h2>
                <span>{title[0]}</span>
                <span className="serif">{title[1]}</span>
            </h2>
            {href.startsWith('http') ? (
                <a className="button button--dark" href={href}>
                    {label}
                </a>
            ) : (
                <Link className="button button--dark" href={href}>
                    {label}
                </Link>
            )}
        </section>
    );
}
