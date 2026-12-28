import schema from '../models/correction.json';
import {Article,record} from './types';
import {articleKeys,extractLinks} from './articles';
import {citationUrl,renderPrompt,renderNewsletter,publicationCount,priorityInstructions,prioritizeParagraphs} from './newsletter';
import {imageSourceCaption} from './crawler';
import {correctNewsletterPunctuation} from './punctuation';
import {markdownLinks} from './punctuation/markdown-links';
import {t} from './i18n';

export const citationKey=(url: string)=>articleKeys({url:citationUrl(url),title:''}).urlKey;
export function sourceIds(text: string, articles: Article[]) {
    const links=markdownLinks(text).map(({from,to})=>text.slice(from,to)).join('\n');
    const keys=new Set(extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:links}]}).map(link=>citationKey(link.url)));
    return articles.filter(article=>keys.has(citationKey(article.url))).map(article=>article.id);
}
const imageBlock=(text: string)=>/^\s*(?:!\[|\[!\[|<(?:img|figure)\b)/i.test(text);
const listBlock=(text: string)=>/^\s*[-*+]\s/.test(text);
const unmark=(text: string)=>text.replace(/~~/g,'');

export function retainedText(paragraph: {text: string;struck: {from: number;to: number}[]}) {
    let start=0;
    const retained=paragraph.struck.map(range=>{const text=paragraph.text.slice(start,range.from);start=range.to;return text;});
    return [...retained,paragraph.text.slice(start)];
}

export function readEdition(markdown: string, articles: Article[]) {
    const parts=markdown.split(/(\r?\n[ \t]*\r?\n+)/);
    const ranges=[...markdown.matchAll(/(?<!\\)~~([\s\S]+?)~~/g)].map(match=>({from:match.index,to:match.index+match[0].length}));
    let offset=0;
    const struck=parts.map(part=>{
        const spans=ranges.filter(range=>range.from<offset+part.length && range.to>offset)
            .map(range=>({from:Math.max(0,range.from-offset),to:Math.min(part.length,range.to-offset)}));
        offset+=part.length;return spans;
    });
    const title=parts.findIndex((part,index)=>index%2===0 && /^#\s+/.test(unmark(part)));
    const introduction=parts.findIndex((part,index)=>index%2===0 && index>title && unmark(part).trim()
        && !imageBlock(unmark(part)) && !listBlock(unmark(part)) && !/^\s*#/.test(unmark(part)));
    const chapeau=introduction>=0 && !sourceIds(parts[introduction],articles).length ? introduction : -1;
    const boundary=parts.findIndex((part,index)=>index%2===0 && index>title && /^#{2,6}\s/.test(part));
    let last=-1;
    for (let index=0;index<parts.length;index+=2) {
        if (boundary>=0 && index>=boundary) break;
        if (index>title && !imageBlock(parts[index]) && !listBlock(parts[index]) && sourceIds(parts[index],articles).length) last=index;
    }
    const paragraphs=parts.flatMap((text,part)=>part%2===0 && part>Math.max(title,chapeau) && part<=last
        && text.trim() && !imageBlock(unmark(text)) && !listBlock(unmark(text)) && !/^\s*#/.test(unmark(text))
        ? [{index:0,part,text,ids:sourceIds(text,articles),struck:struck[part]}] : []);
    paragraphs.forEach((paragraph,index)=>{paragraph.index=index;});
    if (title<0 || !paragraphs.length) throw new Error(t('revisionUnreadable'));
    return {parts,title,chapeau,paragraphs,titleStruck:!!struck[title]?.length,chapeauStruck:!!struck[chapeau]?.length};
}
export type Edition=ReturnType<typeof readEdition>;
export interface Change {index: number;articleId: number | null;text: string}

function annotated(edition: Edition, required: number[], preferred: number[]) {
    return required.length>0 || preferred.length>0 || edition.titleStruck || edition.chapeauStruck;
}

export function correctionRequest(prompt: string, markdown: string, edition: Edition, articles: Article[], required: number[], preferred: number[], language: string, previous: {name: string;content: string}[]) {
    if (!prompt.trim()) throw new Error(t('newsletterPromptEmpty',{file:'correction.md'}));
    const output=structuredClone(schema);
    const allowed=annotated(edition,required,preferred) && preferred.length<=required.length ? required : edition.paragraphs.map(paragraph=>paragraph.index);
    Object.assign(output.properties.changes,{minItems:required.length,maxItems:allowed.length});
    if (allowed.length) Object.assign(output.properties.changes.items.properties.index,{enum:allowed});
    Object.assign(output.properties.changes.items.properties.articleId,{enum:[...articles.map(article=>article.id),null]});
    return {system:t('correctionContract')+priorityInstructions(preferred.flatMap(id=>articles.filter(article=>article.id===id)))+'\n\n'+JSON.stringify({jsonSchema:output}),schema:output,
        input:renderPrompt(prompt,{language,newsletter:markdown,paragraphs:JSON.stringify(edition.paragraphs.map(({index,text,ids,struck})=>({index,text,articleIds:ids,rejected:struck.map(range=>unmark(text.slice(range.from,range.to)))}))),
            required:JSON.stringify(required),preferred:JSON.stringify(preferred),previousNewsletters:JSON.stringify(previous),
            articles:JSON.stringify(articles.map(({id,title,url,authors,content})=>({id,title,url,authors,content})))})};
}

export function parseCorrection(response: string, edition: Edition, articles: Article[], required: number[], preferred: number[], excluded: Set<number>, allowed=new Set(articles.map(article=>article.id))) {
    const invalid=(): never=>{throw new Error(t('revisionInvalid'));};
    let value: Record<string,unknown>;
    try {value=record(JSON.parse(response.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')));} catch {return invalid();}
    if (Object.keys(value).length!==1 || !Array.isArray(value.changes)) return invalid();
    const changes: Change[]=[],indices=new Set<number>();
    const hasAnnotations=annotated(edition,required,preferred);
    const currentIds=new Set(edition.paragraphs.flatMap(paragraph=>paragraph.ids));
    for (const raw of value.changes as unknown[]) {
        const row=record(raw);
        if (Object.keys(row).length!==3 || typeof row.index!=='number' || !Number.isInteger(row.index) || indices.has(row.index)
            || (row.articleId!==null && (typeof row.articleId!=='number' || excluded.has(row.articleId))) || typeof row.text!=='string'
            || /\r?\n\s*\r?\n|^\s*#|!\[|<\/?[a-z]|~~/i.test(row.text)) return invalid();
        const paragraph=edition.paragraphs[row.index],article=articles.find(article=>article.id===row.articleId);
        if (!paragraph || (row.articleId===null ? paragraph.ids.length>0 : !article || !allowed.has(article.id) || !article.content.trim())) return invalid();
        if (!row.text.trim() && (!paragraph.struck.length || retainedText(paragraph).some(text=>text.trim()) || paragraph.ids.length)) return invalid();
        if (hasAnnotations && preferred.length<=required.length && !required.includes(row.index)) return invalid();
        if (!hasAnnotations && article && !paragraph.ids.includes(article.id)) return invalid();
        if (article && !paragraph.ids.includes(article.id) && currentIds.has(article.id)) return invalid();
        const linked=sourceIds(row.text,articles);
        if ((article ? !linked.includes(article.id) : linked.length>0) || linked.some(id=>excluded.has(id) || !allowed.has(id))) return invalid();
        if (required.includes(row.index) && paragraph.ids.some(id=>!excluded.has(id) && !linked.includes(id))) return invalid();
        if (!hasAnnotations && paragraph.ids.some(id=>!linked.includes(id))) return invalid();
        if (paragraph.struck.length && !paragraph.ids.some(id=>excluded.has(id))) {
            let cursor=0;
            for (const retained of retainedText(paragraph).map(text=>text.trim()).filter(Boolean)) {
                const position=row.text.indexOf(retained,cursor);
                if (position<0) return invalid();
                cursor=position+retained.length;
            }
            if (row.text.trim()===unmark(paragraph.text).trim()) return invalid();
        }
        indices.add(row.index);changes.push({index:row.index,articleId:article?.id ?? null,text:row.text.trim()});
    }
    if (required.some(index=>!indices.has(index))) return invalid();
    const finalIds=edition.paragraphs.flatMap(paragraph=>{
        const change=changes.find(change=>change.index===paragraph.index);
        return change ? sourceIds(change.text,articles) : paragraph.ids;
    });
    if (preferred.some(id=>!finalIds.includes(id)) || finalIds.some(id=>excluded.has(id))) return invalid();
    return {changes};
}

export function applyCorrection(edition: Edition, changes: Change[], articles: Article[], excluded: Set<number>, language: string, images: boolean, preferred: Article[] = []) {
    const parts=[...edition.parts],byId=new Map(articles.map(article=>[article.id,article]));
    const bodyIds=new Set(edition.paragraphs.flatMap(paragraph=>{
        const change=changes.find(change=>change.index===paragraph.index);
        return change ? sourceIds(change.text,articles) : paragraph.ids;
    }));
    const removed=new Set(edition.paragraphs.flatMap(paragraph=>paragraph.ids).filter(id=>!bodyIds.has(id)));
    for (const change of changes) {
        const paragraph=edition.paragraphs[change.index],article=change.articleId===null ? undefined : byId.get(change.articleId);
        let text=correctNewsletterPunctuation(change.text,language).trim();
        if (images && article && !paragraph.ids.includes(article.id) && article.image) {
            const image=new URL(article.image),source=new URL(article.url);
            if (!['http:','https:'].includes(image.protocol) || image.username || image.password) throw new Error(t('revisionInvalid'));
            const caption=(article.imageCaption?.trim() || imageSourceCaption(article.title,article.url)).replace(/[\r\n]+/g,' ').replace(/[\\[\]]/g,'\\$&');
            text+='\n\n[!['+caption+'](<'+image.href+'>)](<'+source.href+'>)';
        }
        parts[paragraph.part]=text;
    }
    for (let index=0;index<parts.length;index+=2) {
        if (edition.paragraphs.some(paragraph=>paragraph.part===index)) continue;
        const ids=sourceIds(parts[index],articles);
        if (imageBlock(parts[index]) && ids.some(id=>removed.has(id) || excluded.has(id))) {parts[index]='';continue;}
        parts[index]=parts[index].split('\n').filter(line=>!listBlock(line) || !sourceIds(line,articles).some(id=>bodyIds.has(id) || excluded.has(id))).join('\n');
    }
    if (preferred.length) {
        const blocks=edition.paragraphs.map(paragraph=>{
            let block=parts[paragraph.part];
            for (let index=paragraph.part+2;index<parts.length && imageBlock(parts[index]);index+=2) {
                block+=parts[index-1]+parts[index];
                parts[index-1]='';parts[index]='';
            }
            return block;
        });
        const ordered=prioritizeParagraphs(blocks,preferred);
        edition.paragraphs.forEach((paragraph,index)=>{parts[paragraph.part]=ordered[index];});
        bodyIds.clear();
        for (const text of ordered) for (const id of sourceIds(text,articles)) bodyIds.add(id);
    }
    const main=[...bodyIds].map(id=>byId.get(id)!);
    if (publicationCount(main)<2) throw new Error(t('newsletterMultiplePublications'));
    return {parts,main,demoted:articles.filter(article=>removed.has(article.id) && !excluded.has(article.id))};
}

export function appendBrief(parts: string[], articles: (Article & {category: string})[], lastParagraph: number) {
    if (!articles.length) return;
    const section=renderNewsletter('# Additions\n{{#brief}}\n{{heading}}\n{{#articles}}\n* [{{title}}]({{url}}) - [{{source}}]({{source_url}})\n{{/articles}}\n{{/brief}}',
        {title:'Additions',chapeau:'',paragraphs:[],image:null,used:['existing'],discard:[]},articles).replace(/^#[^\n]*\n\s*/, '');
    const last=parts.map((part,index)=>index%2===0 && index>lastParagraph && listBlock(part)).lastIndexOf(true);
    const heading=parts.findIndex((part,index)=>index%2===0 && index>lastParagraph && /^#{2,6}\s/.test(part));
    if (last>=0) parts[last]+='\n\n'+section.replace(/^### [^\n]*\n\s*/, '');
    else if (heading>=0) parts[heading]+='\n\n'+section.replace(/^### [^\n]*\n\s*/, '');
    else {
        let last=lastParagraph;
        while (last+2<parts.length && imageBlock(parts[last+2])) last+=2;
        parts.splice(last+1,0,'\n\n'+section);
    }
}
