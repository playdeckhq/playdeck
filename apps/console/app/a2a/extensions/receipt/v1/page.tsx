import { ExtensionPage, extensionMetadata } from '../../ExtensionPage';

export const metadata = extensionMetadata('receipt');

export default function ReceiptExtension() {
    return <ExtensionPage slug="receipt" />;
}
