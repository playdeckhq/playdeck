import { ExtensionPage, extensionMetadata } from '../../ExtensionPage';

export const metadata = extensionMetadata('disclosure');

export default function DisclosureExtension() {
    return <ExtensionPage slug="disclosure" />;
}
