import Link from 'next/link';

import { pageMetadata } from '@/lib/metadata';

import { PageShell } from '../../components/PageShell';

import { EXTENSIONS, EXTENSION_VERSION, WRITTEN_ON, extensionOf, extensionPath, extensionUri, type Extension } from './extensions';

export function extensionMetadata(slug: Extension['slug']) {
    const extension = extensionOf(slug);
    return pageMetadata({ title: extension.metaTitle, description: extension.description, path: extensionPath(slug) });
}

/** One of Playdeck's A2A extensions, laid out as the privacy and terms pages are: one column of text. */
export function ExtensionPage({ slug }: { slug: Extension['slug'] }) {
    const extension = extensionOf(slug);
    const others = EXTENSIONS.filter((other) => other.slug !== slug);
    return (
        <PageShell title={extension.title} lede={extension.lede}>
            <div className="container legal legal--flat">
                <p className="legal-date">
                    Version {EXTENSION_VERSION}. Written {WRITTEN_ON}, from the code as it runs that day.
                </p>

                <section className="legal-part">
                    <h2>Identifier</h2>
                    <p>
                        <code className="mono">{extensionUri(slug)}</code>
                    </p>
                    <p>
                        A Playdeck’s Agent Card names this URI under capabilities.extensions. It is Playdeck’s own extension,
                        made with the extension mechanism of the A2A protocol. No standards body has reviewed it.
                    </p>
                    <p>{extension.carried}</p>

                    <h2>What you can rely on</h2>
                    <ul>
                        {extension.rely.map((item) => (
                            <li key={item}>{item}</li>
                        ))}
                    </ul>

                    <h2>Fields</h2>
                    <p>{extension.fieldsIntro}</p>
                    <ul>
                        {extension.fields.map((field) => (
                            <li key={field.name}>
                                <code className="mono">{field.name}</code> ({field.type}): {field.meaning}
                            </li>
                        ))}
                    </ul>

                    <h2>Example</h2>
                    <p>{extension.exampleIntro}</p>
                    <pre className="terminal" aria-label={`An example of the ${slug} extension`}>
                        <code>{extension.example}</code>
                    </pre>

                    <h2>What it does not promise</h2>
                    <ul>
                        {extension.notPromised.map((item) => (
                            <li key={item}>{item}</li>
                        ))}
                    </ul>

                    {extension.notActedOn.length > 0 && (
                        <>
                            <h2>Declared; not acted on yet</h2>
                            <ul>
                                {extension.notActedOn.map((item) => (
                                    <li key={item}>{item}</li>
                                ))}
                            </ul>
                        </>
                    )}

                    <h2>The other extensions</h2>
                    <ul>
                        {others.map((other) => (
                            <li key={other.slug}>
                                <Link href={extensionPath(other.slug)}>{other.metaTitle}</Link>
                            </li>
                        ))}
                    </ul>
                </section>
            </div>
        </PageShell>
    );
}
