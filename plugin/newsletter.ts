import {t} from './i18n';
import {parseData, isExcluded, isPdf, isShortUrl, articleUrl, articleTitle, articleKeys, extractLinks, isEditorialSource} from './articles';
import selectionSchema from '../models/selection.json';
import titlesSchema from '../models/titres.json';
import writerSchema from '../models/writer.json';
import publisherSchema from '../models/publisher.json';
import briefSchema from '../models/bref.json';
import verifierSchema from '../models/verifier.json';
import {Article, FeedEntry, Progress, record, array} from './types';
import {parseHTML} from './html';
import {authorNames} from './authors';
import {publicationDate} from './crawler';
import {domainOf} from './domains';
import {markdownLinks} from './punctuation/markdown-links';

interface Editorial {title: string; chapeau: string; paragraphs: string[]}
export interface Newsletter extends Editorial {
    image: {url: string; source: string; caption: string; verified: boolean; generated?: boolean; markdown?: string} | null;
    paragraphImages?: {paragraph: number; url: string; source: string; caption: string}[];
    used: string[];
    discard: string[];
}
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item: unknown)=>typeof item==='string');

function referenceArticles(articles: Article[], sources: string) {
    const domains=new Set(sources.split(/[\s,;]+/).filter(Boolean).flatMap(source=>{
        try {const domain=domainOf(source);return domain.includes('.') ? [domain] : [];}
        catch {return [];}
    }));
    return articles.filter(article=>{
        try {return domains.has(domainOf(article.url));} catch {return false;}
    });
}

function referenceInstructions(articles: Article[], sources: string) {
    const ids=referenceArticles(articles,sources).map(article=>article.id);
    return ids.length ? '\n\n'+t('referenceSourcesContract',{ids:ids.join(', ')}) : '';
}

function prioritizeReferences(selection: ReturnType<typeof parseSelection>, sources: string, preferred: Article[] = [], count=selection.selected.length) {
    const references=referenceArticles([...selection.selected,...selection.brief],sources);
    if (!references.length && !preferred.length) return selection;
    const candidates=[...new Map([...preferred,...references,...selection.selected].map(article=>[article.id,article])).values()];
    const selected=candidates.slice(0,Math.max(count,selection.selected.length,preferred.length));
    if (selected.length>1 && publicationCount(selected)<2) {
        const other=candidates.find(article=>publicationCount([selected[0],article])>1);
        let replace=selected.length-1;
        while (replace>=0 && preferred.some(item=>item.id===selected[replace].id)) replace--;
        if (other && replace>=0) selected[replace]=other;
        else if (other) selected.push(other);
    }
    const ids=new Set(selected.map(article=>article.id));
    return {...selection,selected,brief:[...selection.selected,...selection.brief].filter(article=>!ids.has(article.id)),
        discard:selection.discard.filter(id=>!ids.has(id))};
}

export function priorityInstructions(preferred: Article[]) {
    return preferred.length ? '\n\n'+t('newsletterPriorityContract')+'\n'+JSON.stringify(preferred.map(({id,title,url})=>({id,title,url}))) : '';
}

export function prioritizeParagraphs(paragraphs: string[], preferred: Article[]) {
    if (!preferred.length) return paragraphs;
    const keys=preferred.map(article=>articleKeys({url:citationUrl(article.url),title:''}).urlKey);
    const ranked=paragraphs.map((text,index)=>{
        const links=markdownLinks(text).map(({from,to})=>text.slice(from,to)).join('\n');
        const linked=new Set(extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:links}]}).map(link=>articleKeys({url:citationUrl(link.url),title:''}).urlKey));
        const rank=keys.findIndex(key=>linked.has(key));
        return {text,index,rank:rank<0 ? keys.length : rank};
    });
    if (!ranked.some(paragraph=>paragraph.rank===0)) throw new Error(t('newsletterInvalid'));
    return ranked.sort((a,b)=>a.rank-b.rank || a.index-b.index).map(paragraph=>paragraph.text);
}

function markedArticles(notes: string[], pattern: RegExp, inferSource=false) {
    const urls=new Set<string>();
    for (const note of notes) {
        const links=markdownLinks(note);
        for (const match of note.matchAll(pattern)) {
            if (links.some(link=>match.index>=link.from && match.index+match[0].length<=link.to
                && (!link.label || match.index<link.label[0] || match.index+match[0].length>link.label[1]))) continue;
            const fragments=[match[1] || match[2],...links.filter(link=>link.from<match.index+match[0].length && link.to>match.index)
                .map(link=>note.slice(link.from,link.to))];
            const text=fragments.join('\n').replace(/~~/g,'');
            let marked=extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text}]});
            if (inferSource && !marked.length) {
                const before=note.slice(0,match.index).split(/\r?\n[ \t]*\r?\n+/).at(-1) || '';
                const after=note.slice(match.index+match[0].length).split(/\r?\n[ \t]*\r?\n+/)[0];
                const paragraph=(before+match[0]+after).replace(/~~/g,'');
                const references=markdownLinks(paragraph).map(({from,to})=>paragraph.slice(from,to)).join('\n');
                marked=extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:references}]});
            }
            for (const link of marked) urls.add(link.url);
        }
    }
    return [...urls];
}

function struckArticles(notes: string[]) {return markedArticles(notes,/(?<!\\)~~([\s\S]+?)~~/g);}
function emphasizedArticles(notes: string[]) {return markedArticles(notes,/(?<!\\)\*\*([\s\S]+?)\*\*|(?<!\\)__([\s\S]+?)__/g,true);}

function day(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
}

function citationUrl(value: string) {
    const url=new URL(value);
    if ((url.hostname==='arxiv.org' || url.hostname.endsWith('.arxiv.org')) && url.pathname.startsWith('/pdf/')) {
        url.pathname=url.pathname.replace(/^\/pdf\//,'/abs/').replace(/\.pdf$/i,'');
    }
    return url.href;
}

function availableForEdition(article: Article, date: string, lastEdition: string, published?: ReadonlySet<string>) {
    if (published?.has(articleKeys({url:citationUrl(article.url),title:''}).urlKey)) return false;
    return !article.usedAt || article.usedAt===date || (/^\d{4}-\d{2}-\d{2}$/.test(article.usedAt)
        && (article.usedAt>lastEdition || (published!==undefined && article.usedAt===lastEdition)) && article.usedAt<date);
}

function availableArticles(text: string, exclusions = '', date = day(), todayNotes: string[] = [], lastEdition = date, published?: ReadonlySet<string>) {
    return parseData(text).articles.filter(article => article.content.trim() && articleUrl(article.url,article.title) && !isPdf(article.url) && !isShortUrl(article.url) && !isExcluded(article,exclusions)
        && article.status === '' && (availableForEdition(article,date,lastEdition,published)
            || (article.usedAt==='unknown' && !published?.has(articleKeys({url:citationUrl(article.url),title:''}).urlKey)
                && todayNotes.some(note=>note.includes(']('+article.url+')') || note.includes(']('+article.url+' ')))));
}

function briefArticles(text: string, exclusions = '', date = day(), lastEdition = date, published?: ReadonlySet<string>) {
    return parseData(text).articles.filter(article=>article.status === 'forbidden' && articleUrl(article.url,article.title)
        && !isShortUrl(article.url) && !isExcluded(article,exclusions) && availableForEdition(article,date,lastEdition,published));
}

function briefRequest(prompt: string, articles: Article[], language: string, previous: {name: string;content: string}[] = []) {
    if (!prompt.trim()) throw new Error(t('newsletterBriefPromptEmpty'));
    const schema = structuredClone(briefSchema);
    const titles = schema.properties.titles;
    Object.assign(titles,{minItems:articles.length,maxItems:articles.length});
    Object.assign(titles.items.properties.id,{enum:articles.map(article=>article.id)});
    return {system:renderPrompt(prompt,{language})+(previous.length ? '\n\n'+t('briefHistoryContract')+'\n'+JSON.stringify(previous) : '')+'\n\n'+JSON.stringify({jsonSchema:schema}),
        input:JSON.stringify(articles.map(({id,title,url,status,content})=>({id,title:articleTitle({url,title}),
            ...(status==='' && content.trim() ? {context:content.slice(0,2000)} : {})}))),schema};
}

function parseBrief(text: string, articles: Article[]): (Article & {category:string})[] {
    const invalid = () => {throw new Error(t('newsletterBriefInvalid'));};
    let result: Record<string,unknown>;
    try {result=record(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));} catch {return invalid();}
    if (!result || typeof result!=='object' || Array.isArray(result) || Object.keys(result).length!==1
        || !Array.isArray(result.titles) || result.titles.length!==articles.length) return invalid();
    const known = new Map(articles.map(article=>[article.id,article])), titles = new Map<number,{title:string;category:string} | null>();
    for (const value of result.titles as unknown[]) {
        const row=record(value);
        if (Object.keys(row).length!==3 || typeof row.id!=='number' || !known.has(row.id)
            || titles.has(row.id) || (row.title!==null && (typeof row.title!=='string' || !row.title.trim()))
            || (row.category!==null && (typeof row.category!=='string' || !row.category.trim()))
            || (row.title===null)!==(row.category===null)) return invalid();
        titles.set(row.id,row.title===null ? null : {title:(row.title as string).trim(),category:(row.category as string).trim()});
    }
    return [...titles].flatMap(([id,translated])=>translated ? [{...known.get(id)!,...translated}] : []);
}

function renderPrompt(prompt: string, values: Record<string,string>) {
    return prompt.replace(/\{\{([^{}]*)\}\}/g, (_match: string,name: string)=>{
        name = name.trim();
        if (!Object.hasOwn(values,name)) throw new Error(t('promptUnknownVariable',{variable:'{{'+name+'}}'}));
        return values[name];
    });
}

function titleRequest(prompt: string, articles: Article[], language: string) {
    if (!prompt.trim()) throw new Error(t('newsletterPromptEmpty',{file:'titres.md'}));
    if (!/\{\{\s*articles\s*\}\}/.test(prompt)) throw new Error(t('titleFilterArticlesMissing',{variable:'{{articles}}'}));
    const schema=structuredClone(titlesSchema);
    for (const key of ['selected','brief','discard'] as const) Object.assign(schema.properties[key].items,{enum:articles.map(article=>article.id)});
    return {system:t('titleFilterContract')+'\n\n'+JSON.stringify({jsonSchema:schema}),schema,
        input:renderPrompt(prompt,{language,articles:JSON.stringify(articles.map(article=>({id:article.id,title:articleTitle(article).slice(0,500),url:article.url.slice(0,2048)})))})};
}

function selectionRequest(prompt: string, articles: Article[], language: string, referenceSources = '', previous: {name: string; content: string}[] = [], feed: FeedEntry[] = [], commentedArticles = 3, excluded: Article[] = [], preferred: Article[] = []) {
    const schema = structuredClone(selectionSchema);
    const ids = articles.map(article=>article.id);
    for (const key of ['selected','brief','discard'] as const) Object.assign(schema.properties[key].items,{enum:ids});
    const editorial=articles.filter(article=>isEditorialSource(article.source)).map(article=>article.id);
    const priority=editorial.length ? '\n\n'+t('editorialSourcesContract',{ids:editorial.join(', ')}) : '';
    const corrections=excluded.length ? '\n\n'+t('selectionExclusionsContract')+'\n'+JSON.stringify(excluded.map(({title,url,content})=>({title,url,content}))) : '';
    const choices=preferred.length ? '\n\n'+t('selectionPreferredContract',{ids:preferred.map(article=>article.id).join(', ')}) : '';
    return {input:articleInput(prompt,articles,language,{commentedArticles:String(commentedArticles),now:new Date().toString(),previousNewsletters:JSON.stringify(previous),AuthorFeed:JSON.stringify(feed),recentPosts:JSON.stringify(feed)}),system:t('selectionContract')+'\n\n'+t('selectionCountContract',{count:commentedArticles})+referenceInstructions(articles,referenceSources)+priority+corrections+choices+'\n\n'+JSON.stringify({jsonSchema:schema}),schema};
}

async function selectArticles(articles: Article[], build: (articles: Article[])=>ReturnType<typeof selectionRequest>,
    respond: (request: ReturnType<typeof selectionRequest>)=>Promise<string>, progress?: Progress): Promise<ReturnType<typeof parseSelection>> {
    if (!articles.length) return {selected:[],brief:[],discard:[]};
    const queue=[articles], batches: {articles: Article[]; request: ReturnType<typeof selectionRequest>}[]=[];
    while (queue.length) {
        const group=queue.pop()!;
        const request=build(group);
        // Codex rejects turn inputs above 1,048,576 characters.
        if (request.input.length<=1000000) batches.push({articles:group,request});
        else {
            if (group.length===1) throw new Error(t('newsletterSelectionTooLarge'));
            const middle=Math.ceil(group.length/2);
            queue.push(group.slice(middle),group.slice(0,middle));
        }
    }
    const selected: Article[]=[], brief: Article[]=[], discard: number[]=[];
    for (const [index,batch] of batches.entries()) {
        if (batches.length>1) progress?.(t('newsletterSelectingBatch',{current:index+1,total:batches.length}));
        const result=parseSelection(await respond(batch.request),batch.articles);
        selected.push(...result.selected);brief.push(...result.brief);discard.push(...result.discard);
    }
    if (batches.length===1 || selected.length<2) return {selected,brief,discard};
    if (selected.length===articles.length) throw new Error(t('newsletterSelectionTooLarge'));
    progress?.(t('newsletterSelecting'));
    const final=await selectArticles(selected,build,respond,progress);
    return {selected:final.selected,brief:[...brief,...final.brief],discard:[...discard,...final.discard]};
}

function isAuthorSource(value: string, feeds: string, posts: FeedEntry[] = []) {
    const canonical=(value: string)=>{
        const url=new URL(articleUrl(value) || value);
        url.hostname=url.hostname.replace(/^www\./,'');url.hash='';url.searchParams.sort();
        return url.href.replace(/\/$/,'');
    };
    let target: URL;
    try {target=new URL(canonical(value));} catch {return false;}
    if (posts.some(post=>{try {return !!post.url && canonical(post.url)===canonical(value);} catch {return false;}})) return true;
    return feedUrls(feeds).some(value=>{
        const feed=new URL(canonical(value));
        const prefix=feed.pathname.replace(/\/(?:feed|rss|atom)(?:\.(?:xml|rss))?\/?$/i,'').replace(/\/$/,'');
        return target.hostname===feed.hostname && (!prefix || target.pathname===prefix || target.pathname.startsWith(prefix+'/'));
    });
}

function assertNoAuthorSources(paragraphs: string[], feeds: string, posts: FeedEntry[]) {
    const urls=paragraphs.join('\n').match(/https?:\/\/[^\s<>"\])]+/g) || [];
    if (urls.some(url=>isAuthorSource(url.replace(/[.,;:!?]+$/,''),feeds,posts))) throw new Error(t('newsletterAuthorSource'));
}

function parseSelection(text: string, articles: Article[]) {
    let result: Record<string,unknown>;
    try {result=record(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));} catch {throw new Error(t('newsletterSelectionInvalid'));}
    const known=new Map(articles.map(article=>[article.id,article]));
    const classified=[...array(result.selected),...array(result.brief),...array(result.discard)];
    if (!result || Object.keys(result).length!==3 || !Array.isArray(result.selected) || !Array.isArray(result.brief) || !Array.isArray(result.discard)
        || classified.length!==known.size
        || new Set(classified).size!==known.size
        || classified.some(id=>typeof id!=='number' || !known.has(id))) throw new Error(t('newsletterSelectionInvalid'));
    const selected=result.selected as number[];
    return {selected:selected.map(id=>known.get(id)!),brief:articles.filter(article=>(result.brief as number[]).includes(article.id)),discard:result.discard as number[]};
}

function parseEditorial(text: string): Pick<Editorial,'paragraphs'> {
    let result: Record<string,unknown>;
    try {result=record(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));} catch {throw new Error(t('newsletterInvalid'));}
    if (Object.keys(result).length!==1 || !strings(result.paragraphs) || result.paragraphs.length<2
        || result.paragraphs.some(paragraph=>!paragraph.trim() || /!\[|<img\b/i.test(paragraph))) throw new Error(t('newsletterInvalid'));
    return {paragraphs:result.paragraphs};
}

function publicationCount(articles: Article[]) {
    return new Set(articles.flatMap(article=>{try {return [domainOf(article.url)];} catch {return [];}})).size;
}

function parseWriter(text: string, articles: Article[], minimum = 2) {
    let result: Record<string,unknown>;
    try {result=record(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));} catch {throw new Error(t('newsletterInvalid'));}
    const ids=new Set(articles.map(article=>article.id));
    if (Object.keys(result).length!==2 || !Array.isArray(result.used) || new Set(result.used).size!==result.used.length
        || result.used.some(id=>typeof id!=='number' || !ids.has(id))) throw new Error(t('newsletterInvalid'));
    if (!result.used.length) {
        if (!Array.isArray(result.paragraphs) || result.paragraphs.length) throw new Error(t('newsletterInvalid'));
        return {paragraphs:[],used:[]};
    }
    const editorial=parseEditorial(JSON.stringify({paragraphs:result.paragraphs}));
    const used=articles.filter(article=>(result.used as number[]).includes(article.id));
    const cited=new Set((editorial.paragraphs.join('\n').match(/https?:\/\/[^\s<>"\]]+/g) || []).flatMap(url=>{
        try {return [domainOf(url.replace(/[),.;!?]+$/g,''))];} catch {return [];}
    }));
    if (publicationCount(used)<2 || publicationCount(used.filter(article=>cited.has(domainOf(article.url))))<2)
        throw Object.assign(new Error(t('newsletterMultiplePublications')),{code:'RP_TOO_FEW_SOURCES'});
    const linked=new Set(extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:editorial.paragraphs.join('\n\n')}]}).map(link=>articleKeys(link).urlKey));
    const commented=used.filter(article=>linked.has(articleKeys(article).urlKey));
    const required=Math.max(minimum,articles.length);
    if (commented.length<required) throw Object.assign(new Error(t('newsletterNotEnoughRelevantSources',{count:commented.length,minimum:required})),{code:'RP_ARTICLE_MINIMUM'});
    return {...editorial,used};
}

function publisherRequest(prompt: string, paragraphs: string[], language: string, preferred: Article[] = []) {
    if (!prompt.trim()) throw new Error(t('newsletterPromptEmpty',{file:'publisher.md'}));
    if (!/\{\{\s*article\s*\}\}/.test(prompt)) throw new Error(t('publisherArticleMissing',{variable:'{{article}}'}));
    const schema=structuredClone(publisherSchema);
    return {system:t('publisherContract')+priorityInstructions(preferred.slice(0,1))+'\n\n'+JSON.stringify({jsonSchema:schema}),schema,
        input:renderPrompt(prompt,{language:language.trim() || 'français',article:paragraphs[0] || ''})};
}

function parsePublisher(text: string, originalFirstParagraph?: string): Pick<Editorial,'title' | 'chapeau'> & {firstParagraph: string} {
    let result: Record<string,unknown>;
    try {result=record(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));} catch {throw new Error(t('newsletterInvalid'));}
    if (Object.keys(result).length!==3 || typeof result.title!=='string' || !result.title.trim()
        || typeof result.chapeau!=='string' || !result.chapeau.trim()
        || typeof result.firstParagraph!=='string' || !result.firstParagraph.trim()
        || /!\[|<img\b|^\s*#|\r?\n\s*\r?\n/i.test(result.firstParagraph)) throw new Error(t('newsletterInvalid'));
    const firstParagraph=result.firstParagraph.trim();
    if (originalFirstParagraph!==undefined) {
        const links=(value: string)=>markdownLinks(value).map(({from,to,label})=>label
            ? value.slice(from,label[0])+value.slice(label[1],to) : value.slice(from,to));
        if (JSON.stringify(links(firstParagraph))!==JSON.stringify(links(originalFirstParagraph))) throw new Error(t('newsletterInvalid'));
    }
    const title=result.title.trim().replace(/^(?:IA|AI|intelligence artificielle)\s*[:：]\s*/i,'');
    if (!title.trim()) throw new Error(t('newsletterInvalid'));
    const chapeau=result.chapeau.trim();
    const count=(chapeau.match(/[\p{L}\p{N}]+(?:[’'‐‑-][\p{L}\p{N}]+)*/gu) || []).length;
    if (count>35) throw Object.assign(new Error(t('newsletterChapeauTooLong',{count})),{code:'CHAPEAU_TOO_LONG'});
    return {title,chapeau,firstParagraph};
}

function verificationRequest(prompt: string, newsletter: Editorial, articles: Article[], language: string) {
    if (!prompt.trim()) throw new Error(t('newsletterPromptEmpty',{file:'verifier.md'}));
    if (!/\{\{\s*newsletter\s*\}\}/.test(prompt)) throw new Error(t('verifierNewsletterMissing',{variable:'{{newsletter}}'}));
    const {title,chapeau,paragraphs}=newsletter;
    const schema=structuredClone(verifierSchema);
    return {system:t('verifierContract')+'\n\n'+JSON.stringify({jsonSchema:schema}),schema,
        input:articleInput(prompt,articles,language,{newsletter:JSON.stringify({title,chapeau,paragraphs})})};
}

function parseVerification(text: string) {
    let result: Record<string,unknown>;
    try {result=record(JSON.parse(text.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));}
    catch {throw new Error(t('newsletterInvalid'));}
    if (Object.keys(result).length!==1 || !Object.hasOwn(result,'issues')
        || !strings(result.issues) || result.issues.some(issue=>!issue.trim())) throw new Error(t('newsletterInvalid'));
    if (result.issues.length) throw new Error(t('newsletterVerificationFailed',{issues:result.issues.join('; ')}));
}

function articleInput(prompt: string, articles: Article[], language: string, values: Record<string,string> = {}) {
    if (!/\{\{\s*articles\s*\}\}/.test(prompt)) throw new Error(t('writerArticlesMissing',{variable:'{{articles}}'}));
    return renderPrompt(prompt,{...values,
        language:language.trim() || 'français',
        articles:JSON.stringify(articles.map(article=>({id:article.id,title:articleTitle(article),url:article.url,publication:new URL(article.url).hostname.replace(/^www\./,''),source:article.source,authors:article.authors || [],
            publish:article.publish,content:article.content}))),
    });
}

function writerRequest(prompt: string, articles: Article[], previous: {name: string; content: string}[], feed: FeedEntry[], language = 'français', referenceSources = '', commentedArticles = 3, preferred: Article[] = []) {
    if (!prompt.trim()) throw new Error(t('writerPromptEmpty'));
    const values = {
        commentedArticles:String(commentedArticles),
        previousNewsletters:JSON.stringify(previous),
        recentPosts:JSON.stringify(feed),
        AuthorFeed:JSON.stringify(feed),
    };
    const editorialSchema = structuredClone(writerSchema);
    Object.assign(editorialSchema.properties.used,{minItems:articles.length,maxItems:articles.length});
    Object.assign(editorialSchema.properties.used.items,{enum:articles.map(article=>article.id)});
    const history=previous.length ? '\n\n'+t('writerHistoryContract')
        + (/\{\{\s*previousNewsletters\s*\}\}/.test(prompt) ? '' : '\n'+JSON.stringify(previous)) : '';
    return {
        system:t('writerContract')+'\n\n'+t('commentedArticlesContract',{count:Math.max(commentedArticles,articles.length)}) + referenceInstructions(articles,referenceSources) + priorityInstructions(preferred) + history + '\n\n' + JSON.stringify({jsonSchema:editorialSchema}),schema:editorialSchema,
        input:articleInput(prompt,articles,language,values),
    };
}

function renderNewsletter(template: string, result: Newsletter, brief: (Pick<Article,'title' | 'url'> & {category?:string;content?:string;status?:string})[] = []) {
    if (!template.trim()) throw new Error(t('newsletterTemplateInvalid'));
    const escape = (value: string) => value.replace(/[\r\n]+/g,' ').replace(/[\\`*_[\]<>]/g,'\\$&');
    const link = (url: string) => new URL(url).href.replace(/[()]/g,char=>char === '(' ? '%28' : '%29');
    const image = result.image?.verified === true && result.image.caption.trim() ? result.image : null;
    const paragraphs=result.paragraphs.map((text,index)=>[text,...(result.paragraphImages || [])
        .filter(image=>image.paragraph===index && image.caption.trim())
        .map(image=>`[![${escape(image.caption)}](${link(image.url)})](${link(image.source)})`)].join('\n\n'));
    interface Context {[key: string]: string | Context[]}
    const values: Context = {
        title:escape(result.title || t('newsletterBriefTitle')),chapeau:escape(result.chapeau),
        paragraphs_before_image:paragraphs.slice(0,2).join('\n\n'),
        image:image ? (image.generated ? image.markdown || `![${escape(image.caption)}](${image.url})` : `[![${escape(image.caption)}](${link(image.url)})](${link(image.source)})`) : '',
        paragraphs_after_image:paragraphs.slice(2).join('\n\n'),
    };
    const briefRows = brief.map(article=>{
        const url=new URL(citationUrl(article.url));
        const domain=url.hostname.replace(/^www\./,'');
        return {title:escape(articleTitle(article)),url:link(url.href),source:escape(domain),source_url:link(url.protocol+'//'+domain+'/'),category:escape(article.category?.trim() || ''),
            full_text:article.status==='' && article.content?.trim() ? '⊞' : ''};
    });
    const groups=new Map<string,typeof briefRows>();
    const frenchCorner=t('newsletterFrenchCorner');
    if (briefRows.some(row=>row.category===frenchCorner)) groups.set(frenchCorner,[]);
    for (const row of briefRows) {
        if (!groups.has(row.category)) groups.set(row.category,[]);
        groups.get(row.category)!.push(row);
    }
    values.articles = [...groups.values()].flat();
    values.editorial = result.used.length ? [{...values}] : [];
    values.brief = [...groups].map(([category,articles],index)=>({
        heading:[index===0 && result.used.length ? '### '+t('newsletterBriefTitle') : '',
            category ? (result.used.length ? '#### ' : '## ')+category : ''].filter(Boolean).join('\n\n'),articles,
    }));
    const render = (text: string,context: Context): string => {
        const tokens = /\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}|\{\{(\w+)\}\}/g;
        if (text.replace(tokens,'').includes('{{')) throw new Error(t('newsletterTemplateInvalid'));
        return text.replace(tokens,(_match: string,section: string,block: string,key: string)=>{
            if (!Object.hasOwn(context,section || key) || (section ? !Array.isArray(context[section]) : typeof context[key] !== 'string')) {
                throw new Error(t('newsletterTemplateInvalid'));
            }
            const value=context[section || key];
            return Array.isArray(value) ? value.map(item=>{
                const rendered=render(block,item);
                return section==='articles' && item.full_text==='⊞' ? rendered.trimEnd()+' ⊞\n' : rendered;
            }).join('\n\n') : value;
        });
    };
    let markdown = render(template,values).replace(/\n{3,}/g,'\n\n').trim();
    if (!/^#\s+\S/.test(markdown)) throw new Error(t('newsletterTemplateInvalid'));
    const imageMarkdown=values.image;
    if (image && typeof imageMarkdown==='string' && !markdown.includes(imageMarkdown)) markdown = markdown.replace(/^(#[^\n]*)(?:\n|$)/,(_match: string,heading: string)=>heading+'\n\n'+imageMarkdown+'\n\n');
    return markdown+'\n';
}

function applyStatuses(text: string, snapshot: Article[], result: Pick<Newsletter,'used' | 'discard'>, date = day(), brief: Article[] = []) {
    const data = parseData(text);
    const original = new Map([...brief,...snapshot].map(article => [article.id,article]));
    const generated = result.used.length>0 || brief.length>0, discarded = new Set(result.discard);
    const published = new Set([...result.used,...brief.map(article=>article.url)]);
    for (const article of data.articles) {
        const before = original.get(article.id);
        if (!before || article.url !== before.url || article.status !== before.status || article.usedAt !== before.usedAt
            || article.content !== before.content || article.title !== before.title) continue;
        if (generated) article.usedAt = published.has(article.url) ? date : '';
        else if (discarded.has(article.url) && !article.usedAt) article.status = 'discard';
    }
    return JSON.stringify(data,null,2) + '\n';
}

function preview(text: string) {
    if (!/^\s*(?:\{|```)/.test(text)) return text;
    const parts = [];
    let field = '', paragraphs = false, end = 0;
    for (const match of text.matchAll(/"((?:[^"\\]|\\.)*)(?:"|$)/g)) {
        if (text.slice(end,match.index).includes(']')) paragraphs = false;
        end = match.index+match[0].length;
        let value: unknown;
        try {value = JSON.parse('"'+match[1]+'"');} catch {continue;}
        if (typeof value!=='string') continue;
        if (text.slice(end).trimStart().startsWith(':')) {field = value;paragraphs = field === 'paragraphs';continue;}
        if (paragraphs || ['title','chapeau','summary','caption','markdown'].includes(field)) {
            parts.push(field === 'title' ? (parts.length ? '### ' : '# ')+value : field === 'chapeau' ? '*'+value+'*' : value);
        }
        field = '';
    }
    return parts.join('\n\n');
}

function feedUrl(value = '') {
    if (!value.trim()) return '';
    let url;
    try { url = new URL(value.trim()); } catch { throw new Error(t('newsletterFeedInvalid')); }
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw new Error(t('newsletterFeedInvalid'));
    if (url.hostname.endsWith('.substack.com') && url.pathname === '/') url.pathname = '/feed';
    url.hash = '';
    return url.href;
}

function feedUrls(value = '') {
    return [...new Set(value.trim().split(/\s+/).filter(Boolean).map(feedUrl))];
}

function readFeed(xml: string, limit = 5, base = '', accept?: (entry: Pick<FeedEntry,'url' | 'publish'>)=>boolean): FeedEntry[] {
    const doc = new DOMParser().parseFromString(xml,'text/xml');
    if (doc.querySelector('parsererror') || !doc.querySelector('rss, feed')) throw new Error(t('newsletterFeedFailed'));
    return [...doc.querySelectorAll('item, entry')].slice(0,limit).flatMap(item => {
        const links = [...item.querySelectorAll('link')];
        const link = links.find(node=>!node.getAttribute('rel') || node.getAttribute('rel')==='alternate') || links[0];
        let url = link?.getAttribute('href') || link?.textContent?.trim() || '';
        if (url) {try {url = new URL(url,base || undefined).href;} catch {url='';}}
        const published = item.querySelector('pubDate, published')?.textContent?.trim()
            || item.getElementsByTagName('dc:date')[0]?.textContent?.trim() || '';
        const timestamp = publicationDate(published) ? Date.parse(published) : NaN;
        const publish=Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : '';
        if (accept && !accept({url,publish})) return [];
        const encoded = item.getElementsByTagName('content:encoded')[0];
        const atomContent = item.querySelector('content');
        const content = encoded?.textContent
            || item.querySelector('description, content, summary')?.textContent || '';
        const plain = (html: string) => {
            const doc=parseHTML(html);
            doc.querySelectorAll('script,style').forEach(node=>node.remove());
            return (doc.body.textContent || '').trim();
        };
        const body = plain(content);
        const title = plain(item.querySelector('title')?.textContent || '');
        let html = encoded?.textContent || '';
        if (!html && atomContent && !atomContent.hasAttribute('src')) {
            const type = atomContent.getAttribute('type') || 'text';
            if (type === 'html') html = atomContent.textContent || '';
            else if (type === 'xhtml') html = [...atomContent.children].map(child=>new XMLSerializer().serializeToString(child)).join('');
            else if (type === 'text') {
                const doc=parseHTML('');
                doc.body.textContent=atomContent.textContent;
                html=new XMLSerializer().serializeToString(doc.body);
            }
        }
        const authors=authorNames([
            ...[...item.getElementsByTagName('dc:creator')].map(node=>node.textContent),
            ...[...item.querySelectorAll('author')].map(node=>node.querySelector('name')?.textContent || node.textContent),
        ]);
        return [{title,url,publish,content:body,html,authors}];
    });
}

export {day, citationUrl, struckArticles, emphasizedArticles, prioritizeReferences, availableArticles, briefArticles, briefRequest, parseBrief, titleRequest, selectionRequest, selectArticles, parseSelection, isAuthorSource, assertNoAuthorSources, parseEditorial, parseWriter, publicationCount, publisherRequest, parsePublisher, verificationRequest, parseVerification, renderPrompt, writerRequest, renderNewsletter, applyStatuses, feedUrl, feedUrls, readFeed, preview};
