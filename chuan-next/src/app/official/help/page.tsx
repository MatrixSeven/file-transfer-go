import { getHelpSections } from '@/lib/help-content';
import HelpPageClient from './HelpPageClient';

export default async function HelpPage() {
  const sections = await getHelpSections();
  return <HelpPageClient sections={sections} />;
}
