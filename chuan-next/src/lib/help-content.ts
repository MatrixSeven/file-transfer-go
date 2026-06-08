import fs from 'fs';
import path from 'path';
import matter from 'gray-matter';
import { remark } from 'remark';
import headingId from 'remark-heading-id';
import html from 'remark-html';

export interface HelpSection {
  slug: string;
  title: string;
  icon: string;
  order: number;
  contentHtml: string;
  children?: { id: string; title: string; icon: string }[];
}

const contentDir = path.join(process.cwd(), 'content/help');

export async function getHelpSections(): Promise<HelpSection[]> {
  const files = fs.readdirSync(contentDir).filter(f => f.endsWith('.md')).sort();

  const sections = await Promise.all(
    files.map(async (file) => {
      const filePath = path.join(contentDir, file);
      const fileContents = fs.readFileSync(filePath, 'utf8');
      const { data, content } = matter(fileContents);

      const processedContent = await remark().use(headingId).use(html).process(content);
      const contentHtml = processedContent.toString().replace(/id="user-content-/g, 'id="');

      const slug = file.replace(/^\d+-/, '').replace(/\.md$/, '');

      return {
        slug,
        title: data.title as string,
        icon: data.icon as string,
        order: data.order as number,
        contentHtml,
        children: data.children as { id: string; title: string; icon: string }[] | undefined,
      };
    }),
  );

  return sections.sort((a, b) => a.order - b.order);
}
