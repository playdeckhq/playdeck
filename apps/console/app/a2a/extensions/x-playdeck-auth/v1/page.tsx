import { ExtensionPage, extensionMetadata } from '../../ExtensionPage';

export const metadata = extensionMetadata('x-playdeck-auth');

export default function SignedMessageExtension() {
    return <ExtensionPage slug="x-playdeck-auth" />;
}
