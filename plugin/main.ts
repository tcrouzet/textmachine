import {FolderPicker as SharedFolderPicker} from './obsidian-toolbox/src/ui/folder-picker';
import {validFolderName} from './obsidian-toolbox/src/ui/folder-name';
import { App, Plugin, PluginSettingTab, Setting, SettingGroup, ButtonComponent, Notice, addIcon, setIcon, requestUrl, requireApiVersion, Modal, TFolder, TFile, getLanguage } from 'obsidian';
import { shell } from 'electron';
import { BrowserWindow } from '@electron/remote';
import { randomUUID, createHash } from 'node:crypto';
import * as i18n from './i18n';
import * as gmail from './gmail';
import * as articles from './articles';
import * as crawler from './crawler';
import * as browser from './browser';
import * as ai from './ai/config';
import * as codex from './ai/codex';
import {cli} from './obsidian-toolbox/src/ai/cli';
import {renderAI} from './ai/settings';
import {Settings, NewsletterProfile, Account, Label, Progress, Action, AIProvider, Article, FeedEntry, Model, Connection, SettingRow, SettingsGroup, errorOf, record} from './types';
import {newsletterDefaults,newsletterValues,newsletterProfiles,readProfiles,readImageMode,foldersOverlap} from './profiles';
import * as newsletter from './newsletter';
import * as revision from './revision';
import * as generation from './ai/generate';
import * as imageGeneration from './ai/image';
import {correctNewsletterPunctuation} from './punctuation';
import {rewriteRequest,parseRewrite} from './ai/rewrite';
import {createIllustration} from './illustration';
import writerPrompt from '../prompts/writer.md';
import publisherPrompt from '../prompts/publisher.md';
import newsletterTemplate from '../models/newsletter.md';
import imagePrompt from '../prompts/image.md';
import rewriterPrompt from '../prompts/rewriter.md';
import brefPrompt from '../prompts/bref.md';
import selectionPrompt from '../prompts/sélection.md';
import correctionPrompt from '../prompts/correction.md';
import titlesPrompt from '../prompts/titres.md';
import textMachineIcon from '../icon.svg';
const {t} = i18n;
const prompts = {'titres.md':titlesPrompt,'sélection.md':selectionPrompt,'writer.md':writerPrompt,'bref.md':brefPrompt,
    'rewriter.md':rewriterPrompt,'publisher.md':publisherPrompt,'image.md':imagePrompt,'correction.md':correctionPrompt};
type PromptName = keyof typeof prompts;
interface PromptDefinition {file: PromptName | 'newsletter.md'; name: string; desc: string; variables: string}
interface SourceAttempt {
    method: 'http' | 'browser';
    httpStatus: number | null;
    finalUrl: string;
    contentType: string;
    htmlLength: number;
    contentLength: number;
    publish: string;
    elapsedMs: number;
    outcome: string;
    failure: string;
}
interface SourceProbe {id: number; url: string; outcome: string; attempts: SourceAttempt[]; failure?: string}

function reportUrl(value: string) {
    try {
        const url=new URL(value);
        return url.origin+url.pathname;
    } catch {return '';}
}

function destructive(button: ButtonComponent) {
    if (requireApiVersion('1.13.0')) return button.setDestructive();
    button.buttonEl.addClass('mod-warning');
    return button;
}

export default class TextMachine extends Plugin {
    declare settings: Settings;
    i18n = i18n;
    browser = browser;
    gmail = gmail;
    articles = articles;
    crawler = crawler;
    ai = ai;
    codex = codex;
    cli = cli;
    newsletter = newsletter;
    generate = generation.generate;
    createIllustration = createIllustration;
    generateIllustration = imageGeneration.generate;
    request = requestUrl;
    requestAI = generation.requestStream;
    renderAI = renderAI;
    labels: Label[] = [];
    busy = false;
    loaded = false;
    disposed = false;
    authorizationRequired = false;
    account: Account | null = null;
    email = '';
    oauth: ReturnType<typeof gmail.parseCredentials> | null = null;
    client: InstanceType<typeof gmail.GmailClient> | null = null;
    configurationError = '';
    auth: AbortController | null = null;
    aiController: AbortController | null = null;
    crawlController: AbortController | null = null;
    private titleChecks = new Set<string>();
    runDialog: TextMachineRun | null = null;
    folderIconDocuments = new Set<Document>();
    loadPage = (url: string, signal: AbortSignal | undefined, blocked: (url: string) => boolean) => browser.retrievePage(url, signal, blocked, BrowserWindow);

    async onload() {
        i18n.setLocale(getLanguage());
        this.gmail = gmail;
        this.articles = articles;
        this.crawler = crawler;
        this.loadPage = (url, signal, blocked) => browser.retrievePage(url, signal, blocked, BrowserWindow);
        this.ai = ai;
        this.codex = codex;
        this.renderAI = renderAI;
        const {newsletterFeed:legacyFeed,generateImages:legacyImages,...storedSettings} = record(await this.loadData());
        delete storedSettings.minimumSources;
        const defaults: Settings = {...this.ai.defaults,...newsletterDefaults,secretKey:'',
            authorFeeds:typeof legacyFeed==='string' ? legacyFeed : '',debug:false,keepUnread:false,activeNewsletter:'',newsletters:[],anthropicSecretId:undefined,openaiSecretId:undefined};
        this.settings = {...storedSettings,...defaults};
        for (const key of Object.keys(defaults) as (keyof Settings)[]) {
            const value=storedSettings[key];
            if (key!=='debug' && key!=='keepUnread' && key!=='imageMode' && key!=='commentedArticles' && key!=='newsletters' && typeof value==='string') this.settings[key]=value;
        }
        if (typeof storedSettings.commentedArticles==='number' && Number.isSafeInteger(storedSettings.commentedArticles) && storedSettings.commentedArticles>=2)
            this.settings.commentedArticles=storedSettings.commentedArticles;
        this.settings.debug=storedSettings.debug===true;
        this.settings.keepUnread=typeof storedSettings.keepUnread==='boolean' ? storedSettings.keepUnread : storedSettings.debug===true;
        this.settings.imageMode=readImageMode(storedSettings.imageMode,legacyImages);
        for (const key of ['codexEffort','claudeCodeEffort'] as const)
            this.settings[key]=/^[a-z][a-z0-9_-]{0,31}$/.test(this.settings[key].trim()) ? this.settings[key].trim() : this.ai.defaults[key];
        this.settings.newsletters=readProfiles(storedSettings.newsletters,this.settings);
        if (this.settings.activeNewsletter && !this.settings.newsletters.some(profile=>profile.id===this.settings.activeNewsletter)) throw new Error(t('invalidNewsletters'));
        this.settings.activeNewsletter ||= this.settings.newsletters[0].id;
        if (legacyFeed!==undefined || storedSettings.newsletters===undefined) await this.saveData(this.settings);
        this.labels = [];
        this.busy = false;
        this.loaded = false;
        this.disposed = false;
        this.authorizationRequired = false;
        if (!this.app.secretStorage) {
            new Notice(t('requiresVersion'));
            return;
        }
        if (!this.settings.secretKey) {
            this.settings.secretKey = 'text-machine-' + randomUUID();
            await this.saveData(this.settings);
        }
        let migratedAISecrets = false;
        for (const provider of ['anthropic', 'openai'] as const) {
            const field = `${provider}SecretId` as const;
            if (this.settings[field] === undefined) {
                const legacyId = this.settings.secretKey + '-ai-' + provider;
                this.settings[field] = this.app.secretStorage.getSecret(legacyId) ? legacyId : '';
                migratedAISecrets = true;
            }
        }
        if (migratedAISecrets) await this.saveData(this.settings);
        try {
            const stored = this.app.secretStorage.getSecret(this.settings.secretKey);
            const account = stored ? record(JSON.parse(stored)) : null;
            if (account && (typeof account.clientId!=='string' || typeof account.email!=='string'
                || (account.scope!==undefined && typeof account.scope!=='string')
                || (account.refreshToken!==undefined && typeof account.refreshToken!=='string'))) throw new Error();
            this.account = account as Account | null;
        } catch {
            this.account = null;
            new Notice(t('unreadableSession'));
        }
        this.email = this.account?.email || '';
        this.oauth = null;
        try {
            const json = await this.app.vault.adapter.read(this.manifest.dir + '/oauth-client.json');
            this.oauth = this.gmail.parseCredentials(json);
        } catch {
            this.configurationError = t('oauthNotConfigured');
        }
        this.makeClient();
        addIcon('text-machine', textMachineIcon);
        this.addCommand({id:'test-writing',name:t('testWriting'),checkCallback:checking=>{
            if (!this.settings.debug || !this.dataReady || this.busy || this.runDialog) return false;
            if (!checking) void this.openTextMachine(this.settings.outputFolder,true).catch(caught=>new Notice(errorOf(caught).message));
            return true;
        }});
        this.addSettingTab(new GmailSettings(this.app, this));
        this.app.workspace.onLayoutReady(async () => {
            if (this.disposed) return;
            this.observeFolderIcons(document);
            if (this.dataReady) {
                const file = this.dataFile;
                try { await this.app.vault.process(file,text=>this.articles.withIds(text)); }
                catch (caught) { new Notice(errorOf(caught).message); }
            }
        });
        this.registerEvent(this.app.workspace.on('window-open', (_workspace, win) => this.observeFolderIcons(win.document)));
        this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
            if (!(file instanceof TFolder) || (!this.newsletters.some(profile=>profile.outputFolder===file.path) && this.dataReady)) return;
            menu.addItem(item => item.setTitle('Text Machine').setIcon('text-machine').setDisabled(this.busy && this.runDialog?.folderPath!==file.path)
                .onClick(() => {void this.openTextMachine(file.path).catch(caught=>new Notice(errorOf(caught).message));}));
            if (this.settings.debug && this.newsletters.some(profile=>profile.outputFolder===file.path)) {
                menu.addItem(item=>item.setTitle(t('testWriting')).setIcon('text-machine').setDisabled(this.busy || !!this.runDialog)
                    .onClick(()=>{void this.openTextMachine(file.path,true).catch(caught=>new Notice(errorOf(caught).message));}));
            }
        }));
    }

    override async saveData(settings: Settings) {
        const newsletters=newsletterProfiles(settings);
        await super.saveData({...settings,newsletters});
        settings.newsletters=newsletters;
    }

    get newsletters() {return newsletterProfiles(this.settings);}

    async selectNewsletter(id: string) {
        if (this.busy || this.aiController || this.runDialog) throw new Error(t('promptBusy'));
        const newsletters=this.newsletters,profile=newsletters.find(item=>item.id===id);
        if (!profile) throw new Error(t('invalidNewsletters'));
        this.busy=true;
        try {
            const next={...this.settings,...newsletterValues(profile),activeNewsletter:id,newsletters};
            await this.saveData(next);
            this.settings=next;
            this.updateFolderIcon();
        } finally {this.busy=false;}
    }

    async createNewsletter(name: string) {
        if (this.busy || this.aiController || this.runDialog) throw new Error(t('promptBusy'));
        name=name.trim();
        if (!name || this.newsletters.some(profile=>profile.name.toLocaleLowerCase()===name.toLocaleLowerCase())) throw new Error(t('newsletterNameInvalid'));
        this.busy=true;
        try {
            const copies: Record<string,string>={};
            for (const file of [...Object.keys(prompts),'newsletter.md'] as PromptDefinition['file'][]) copies[file]=await this.readPrompt(file);
            const profile: NewsletterProfile={...newsletterDefaults,newsletterLanguage:this.settings.newsletterLanguage,id:randomUUID(),name,prompts:copies};
            const next={...this.settings,...newsletterValues(profile),activeNewsletter:profile.id,newsletters:[...this.newsletters,profile]};
            await this.saveData(next);
            this.settings=next;
            this.updateFolderIcon();
            return profile;
        } finally {this.busy=false;}
    }

    observeFolderIcons(doc: Document) {
        if (this.folderIconDocuments.has(doc)) return;
        this.folderIconDocuments.add(doc);
        const observer = new MutationObserver(() => this.updateFolderIcon());
        observer.observe(doc.body,{childList:true,subtree:true,attributes:true,attributeFilter:['data-path']});
        this.register(() => {
            observer.disconnect();
            doc.querySelectorAll('.text-machine-folder').forEach(el=>el.classList.remove('text-machine-folder'));
            this.folderIconDocuments.delete(doc);
        });
        this.updateFolderIcon();
    }

    updateFolderIcon() {
        const folders=new Set(this.newsletters.map(profile=>profile.outputFolder).filter(Boolean));
        for (const doc of this.folderIconDocuments) {
            for (const el of doc.querySelectorAll('.nav-folder-title')) {
                el.classList.toggle('text-machine-folder',folders.has(el.getAttribute('data-path') || ''));
            }
        }
    }

    getAIKey(provider: AIProvider) {
        const id = this.settings[`${provider}SecretId`];
        return id ? this.app.secretStorage.getSecret(id) || '' : '';
    }

    async setAISecret(provider: AIProvider, id: string | null) {
        this.settings[`${provider}SecretId`] = id || '';
        await this.saveData(this.settings);
    }

    getAIConnection() {
        return this.ai.getConnection(this.settings, (provider: AIProvider) => this.getAIKey(provider));
    }

    async generateRequest(request: {system: string;input: string;schema?: object}, connection: Connection, signal: AbortSignal, progress?: Progress) {
        if (connection.provider==='claude-code') {
            const result=await this.cli[connection.provider].call({system:request.schema
                ? request.system+'\n\nReturn only JSON matching this schema: '+JSON.stringify(request.schema) : request.system,
                userText:request.input, model:connection.model, effort:connection.effort, signal, onModel:model=>progress?.('',false,false,'Claude Code · '+model)});
            if (result.error || result.text===null) throw new Error(result.error ?? t('newsletterInvalid'));
            return result.text;
        }
        return connection.provider==='codex'
            ? this.codex.generate(await this.codex.findCodex(),request.system,request.input,connection.model,signal,progress,request.schema,undefined,connection.effort)
            : this.generate(connection,request.system,request.input,this.requestAI,signal,progress);
    }

    get isConnected() {
        return !!(this.client && this.account?.email && this.account?.refreshToken
            && this.account.clientId === this.oauth?.clientId && !this.authorizationRequired
            && this.account.scope?.split(' ').includes(this.gmail.SCOPE));
    }

    async openTextMachine(folderPath: string, testWriting=false) {
        if (this.disposed || (this.busy && this.runDialog?.folderPath!==folderPath)) return;
        if (this.runDialog?.closed) {
            if (this.runDialog.working && !this.runDialog.controller?.signal.aborted) {
                this.runDialog.closed=false;
                this.runDialog.open();
                return;
            }
            await this.runDialog.finished;
        }
        if (this.busy || this.runDialog) return;
        const profile=this.newsletters.find(item=>item.outputFolder===folderPath);
        if (profile && profile.id!==this.settings.activeNewsletter) await this.selectNewsletter(profile.id);
        if (this.busy || this.runDialog || this.disposed) return;
        this.runDialog = new TextMachineRun(this.app, this, folderPath,testWriting);
        this.runDialog.open();
    }

    makeClient() {
        const refreshToken = this.account?.clientId === this.oauth?.clientId ? this.account?.refreshToken : '';
        this.client = this.oauth ? new this.gmail.GmailClient({ ...this.oauth, refreshToken }, requestUrl, async (refreshToken: string) => {
            if (this.disposed) throw new Error(t('pluginDisabled'));
            this.account!.refreshToken = refreshToken;
            this.saveAccount();
        }) : null;
    }

    saveAccount() {
        this.app.secretStorage.setSecret(this.settings.secretKey, JSON.stringify(this.account));
    }

    async connect() {
        const email = this.email.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(t('invalidEmail'));
        if (!this.oauth) throw new Error(this.configurationError);
        this.auth = new AbortController();
        try {
            const tokens = await this.gmail.authorize(this.oauth, requestUrl, (url: string) => shell.openExternal(url), this.auth.signal, email);
            if (this.disposed) return;
            const account: Account = { email:'', clientId: this.oauth.clientId, scope: tokens.scope };
            let committed = false;
            const client = new this.gmail.GmailClient(this.oauth, requestUrl, async (refreshToken: string) => {
                if (this.disposed) throw new Error(t('pluginDisabled'));
                account.refreshToken = refreshToken;
                if (committed) this.saveAccount();
            });
            await client.setTokens(tokens);
            const profile = await client.get('profile');
            if (typeof profile.emailAddress !== 'string') throw new Error(t('unknownAccount'));
            const labels = await client.labels();
            if (this.disposed) return;
            account.email = profile.emailAddress;
            const sameAccount = this.account?.email?.toLowerCase() === account.email.toLowerCase();
            const labelId = sameAccount && labels.some((label: Label) => label.id === this.settings.labelId) ? this.settings.labelId : '';
            const next={...this.settings,labelId,newsletters:this.newsletters.map(item=>({...item,
                labelId:sameAccount && labels.some(label=>label.id===item.labelId) ? item.labelId : ''}))};
            await this.saveData(next);
            this.account = account;
            this.client = client;
            this.email = account.email;
            this.settings=next;
            this.labels = labels;
            this.loaded = true;
            this.authorizationRequired = false;
            committed = true;
            this.saveAccount();
        } finally {
            this.auth = null;
        }
    }

    async refreshLabels() {
        this.loaded = true;
        this.labels = await this.client!.labels();
        if (this.settings.labelId && !this.labels.some((label: Label) => label.id === this.settings.labelId)) {
            this.settings.labelId = '';
            await this.saveData(this.settings);
            new Notice(t('labelRemoved'));
        }
    }

    async disconnect() {
        await this.client!.disconnect();
        this.account = null;
        this.saveAccount();
        this.settings.labelId = '';
        this.settings.newsletters=this.newsletters.map(profile=>({...profile,labelId:''}));
        this.labels = [];
        this.loaded = false;
        this.makeClient();
        await this.saveData(this.settings);
    }

    get dataPath() {
        return (this.settings.outputFolder ? this.settings.outputFolder + '/' : '') + 'textmachine.json';
    }

    get dataReady() {
        return !!this.settings.outputFolder
            && this.app.vault.getAbstractFileByPath(this.settings.outputFolder) instanceof TFolder
            && this.app.vault.getAbstractFileByPath(this.dataPath) instanceof TFile;
    }

    get dataFile(): TFile {
        const file=this.app.vault.getAbstractFileByPath(this.dataPath);
        if (!(file instanceof TFile)) throw new Error(t('createFolderFirst'));
        return file;
    }

    get currentEdition(): TFile | null {
        if (!this.dataReady) return null;
        const file=this.app.vault.getAbstractFileByPath(this.settings.outputFolder+'/text-machine-'+this.newsletter.day()+'.md');
        return file instanceof TFile ? file : null;
    }

    async ensureData(folderPath = this.settings.outputFolder) {
        const vault = this.app.vault;
        if (typeof folderPath !== 'string' || !folderPath || (folderPath && folderPath.split('/').some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part)))) {
            throw new Error(t('chooseVaultFolder'));
        }
        if (this.newsletters.some(profile=>profile.id!==this.settings.activeNewsletter && foldersOverlap(profile.outputFolder,folderPath))) throw new Error(t('newsletterFolderUsed'));
        const parentPath = folderPath.split('/').slice(0, -1).join('/');
        if (parentPath && !(vault.getAbstractFileByPath(parentPath) instanceof TFolder)) {
            throw new Error(t('parentMoved'));
        }
        const folder = folderPath ? vault.getAbstractFileByPath(folderPath) : vault.getRoot();
        if (!folder) await vault.createFolder(folderPath);
        else if (!(folder instanceof TFolder)) throw new Error(t('fileAtFolderPath'));
        const contents = await vault.adapter.list(folderPath);
        if (contents.files.length || contents.folders.length) throw new Error(t('chooseEmptyFolderError'));
        return await vault.create(folderPath + '/textmachine.json', JSON.stringify({ version: 1, articles: [] }, null, 2) + '\n');
    }

    async moveData(parentPath: string) {
        if (this.busy) throw new Error(t('promptBusy'));
        if (!this.dataReady) throw new Error(t('createFolderFirst'));
        const vault=this.app.vault, source=this.settings.outputFolder;
        const folder=vault.getAbstractFileByPath(source);
        if (!(folder instanceof TFolder)) throw new Error(t('parentMoved'));
        const parent=parentPath ? vault.getAbstractFileByPath(parentPath) : vault.getRoot();
        if (!(parent instanceof TFolder)) throw new Error(t('parentMoved'));
        const destination=(parentPath ? parentPath+'/' : '')+folder.name;
        if (destination===source) return;
        if (this.newsletters.some(profile=>profile.id!==this.settings.activeNewsletter && foldersOverlap(profile.outputFolder,destination))) throw new Error(t('newsletterFolderUsed'));
        if (parentPath===source || parentPath.startsWith(source+'/')) throw new Error(t('folderMoveInside'));
        if (vault.getAbstractFileByPath(destination)) throw new Error(t('folderNameExists'));
        this.busy=true;
        try {
            await this.app.fileManager.renameFile(folder,destination);
            this.settings.outputFolder=destination;
            this.updateFolderIcon();
            try {await this.saveData(this.settings);}
            catch (caught) {throw new Error(t('folderMovedSaveFailed',{path:destination,error:errorOf(caught).message}));}
        } finally {this.busy=false;}
    }

    get blockedPath() {
        return this.settings.outputFolder + '/blocked.json';
    }

    async readBlocked() {
        const file = this.app.vault.getAbstractFileByPath(this.blockedPath);
        if (file && !(file instanceof TFile)) throw new Error(t('invalidBlockedFile'));
        return file ? this.crawler.parseBlocked(await this.app.vault.read(file)) : [];
    }

    async testBlockedSources(progress?: Progress) {
        if (this.crawlController) throw new Error(t('blockedTestBusy'));
        const vault=this.app.vault, log=this.dataFile;
        const domains=await this.readBlocked();
        const articles=this.articles.parseData(await vault.read(log)).articles;
        const sources=domains.map(domain=>{
            const matches=[...new Map(articles.filter(article=>this.crawler.isBlocked(article.url,[domain])).map(article=>[article.url,article])).values()];
            const targets=matches.filter(article=>!this.articles.isPdf(article.url));
            return {domain,skippedPdfs:matches.length-targets.length,reason:targets.length ? '' : matches.length ? 'pdf-only' : 'no-article-url',
                articles:targets.slice(0,1).map((article): SourceProbe=>({id:article.id,url:reportUrl(article.url),outcome:'pending',attempts:[]}))};
        });
        const report={version:1,pluginVersion:this.manifest.version,startedAt:new Date().toISOString(),finishedAt:'',cancelled:false,sources};
        const path=this.settings.outputFolder+'/blocked-report-'+report.startedAt.replace(/[:.]/g,'-')+'.json';
        const controller=this.crawlController=new AbortController();
        try {
            const file=await vault.create(path,JSON.stringify(report,null,2)+'\n');
            const total=sources.reduce((count,source)=>count+source.articles.length,0);
            let current=0;
            for (const source of sources) {
                for (const target of source.articles) {
                    if (controller.signal.aborted) break;
                    current++;
                    const url=articles.find(article=>article.id===target.id)!.url;
                    progress?.(t('blockedTestProgress',{current,total,url:target.url}));
                    target.outcome='running';
                    try {
                        const page=await this.browser.retrievePage(url,controller.signal,()=>false,BrowserWindow,this.browser.fetchPage,(method,page,elapsedMs)=>{
                            const pdf=this.articles.isPdf(page.url,page.contentType) || page.status===415 || page.html.trimStart().startsWith('%PDF-');
                            const extracted=!pdf && !page.failure && page.status>=200 && page.status<300 && page.html ? this.crawler.extractPage(page.html,page.url) : null;
                            const outcome=pdf ? 'pdf' : page.failure ? 'network-error' : page.status<200 || page.status>=300 ? 'http-error'
                                : extracted?.content ? 'readable' : extracted?.blocked ? 'restricted' : 'no-content';
                            target.attempts.push({method,httpStatus:page.failure ? null : page.status,finalUrl:reportUrl(page.url),contentType:page.contentType || '',
                                htmlLength:page.html.length,contentLength:extracted?.content?.length || 0,publish:extracted?.publish || '',elapsedMs,outcome,failure:page.failure || ''});
                            target.outcome=outcome;
                            progress?.(t('blockedTestProgress',{current,total,url:target.url})+' · '+method);
                        });
                        if (page.failure) {target.outcome='network-error';target.failure=page.failure;}
                    } catch (caught) {
                        target.outcome=controller.signal.aborted ? 'cancelled' : 'error';
                        if (!controller.signal.aborted) target.failure=this.browser.failureCode(caught);
                    }
                    await vault.modify(file,JSON.stringify(report,null,2)+'\n');
                }
                if (controller.signal.aborted) break;
            }
            report.cancelled=controller.signal.aborted;
            report.finishedAt=new Date().toISOString();
            await vault.modify(file,JSON.stringify(report,null,2)+'\n');
            return file;
        } finally {if (this.crawlController===controller) this.crawlController=null;}
    }

    private async filterTitles(articles: Article[], signal: AbortSignal, progress?: Progress) {
        const discard=new Set<number>();
        if (!articles.length) return discard;
        const prompt=await this.readPrompt('titres.md');
        const context=this.newsletter.renderPrompt(prompt,{articles:'',language:this.settings.newsletterLanguage});
        const key=(article: Article)=>createHash('sha256').update(JSON.stringify([context,article.url,article.title])).digest('hex');
        const candidates=articles.filter(article=>!this.titleChecks.has(key(article)));
        if (!candidates.length) return discard;
        const connection=this.getAIConnection(),originals=new Map(candidates.map(article=>[article.id,article]));
        const provider=connection.provider==='claude-code' ? 'Claude Code' : connection.provider==='codex' ? 'Codex' : connection.provider==='anthropic' ? 'Anthropic' : connection.baseUrl ? t('aiLocalServer') : 'OpenAI';
        const check=()=>{if (this.disposed || signal.aborted) throw new Error(t('newsletterCancelled'));};
        check();
        for (let offset=0;offset<candidates.length;offset+=100) {
            const batch=candidates.slice(offset,offset+100);
            const request=this.newsletter.titleRequest(prompt,batch,this.settings.newsletterLanguage);
            progress?.(t('newsletterFilteringTitles',{current:offset+batch.length,total:candidates.length}),false,false,provider+' · '+(connection.model || t('aiDefaultCliModel')));
            const response=await this.generateRequest(request,connection,signal,progress);
            check();
            for (const id of this.newsletter.parseSelection(response,batch).discard) discard.add(id);
        }
        if (discard.size) await this.app.vault.process(this.dataFile,text=>{
            check();
            const data=this.articles.parseData(text);
            for (const saved of data.articles) {
                const original=originals.get(saved.id);
                if (original && discard.has(saved.id) && saved.url===original.url && saved.title===original.title
                    && saved.status===original.status && saved.content===original.content && saved.usedAt===original.usedAt) saved.status='discard';
            }
            return JSON.stringify(data,null,2)+'\n';
        });
        for (const article of candidates) if (!discard.has(article.id)) this.titleChecks.add(key(article));
        return discard;
    }

    async crawlArticles(progress?: Progress, signal?: AbortSignal) {
        const vault = this.app.vault;
        const log = this.dataFile;
        const blocked = await this.readBlocked();
        const blockedFile = vault.getAbstractFileByPath(this.blockedPath);
        if (blockedFile && !(blockedFile instanceof TFile)) throw new Error(t('invalidBlockedFile'));
        if (blockedFile) await vault.process(blockedFile, text => JSON.stringify(this.crawler.parseBlocked(text), null, 2) + '\n');
        const articles = this.articles.parseData(await vault.read(log)).articles;
        if (signal?.aborted) throw new Error(t('newsletterCancelled'));
        const controller=this.crawlController = new AbortController();
        const abort=()=>controller.abort();
        signal?.addEventListener('abort',abort,{once:true});
        try {
            const candidates=articles.filter(article=>article.status==='' && !article.content && !article.usedAt
                && !this.articles.isPdf(article.url) && !this.crawler.isBlocked(article.url,blocked));
            const discarded=await this.filterTitles(candidates,controller.signal,progress);
            for (const article of articles) {
                if (this.disposed) throw new Error(t('pluginDisabled'));
                if (controller.signal.aborted) throw new Error(t('newsletterCancelled'));
                if (discarded.has(article.id)) continue;
                const short=this.articles.isShortUrl(article.url);
                if ((article.status === 'forbidden' && !short) || article.status === '404' || article.status === 'discard' || (!article.content && article.usedAt)) continue;
                if (this.articles.isPdf(article.url) || this.crawler.isBlocked(article.url,blocked)) {
                    await vault.process(log,text => {
                        const current = this.articles.parseData(text);
                        const saved = current.articles.find((item: Article)=>item.url === article.url);
                        if (saved) saved.status = 'forbidden';
                        return JSON.stringify(current,null,2) + '\n';
                    });
                    continue;
                }
                if (article.content && !short) continue;
                progress?.(t('crawlingArticle', {url:article.url}));
                const before = JSON.stringify(blocked);
                const result = await this.crawler.crawl(article, blocked, this.crawlController.signal, this.loadPage);
                if (JSON.stringify(blocked) !== before) {
                    const blockedFile = vault.getAbstractFileByPath(this.blockedPath);
                    if (blockedFile && !(blockedFile instanceof TFile)) throw new Error(t('invalidBlockedFile'));
                    if (blockedFile) await vault.process(blockedFile, text => {
                        const current = this.crawler.parseBlocked(text);
                        for (const domain of blocked) this.crawler.block(current, domain);
                        return JSON.stringify(current, null, 2) + '\n';
                    });
                    else await vault.create(this.blockedPath, JSON.stringify(blocked, null, 2) + '\n');
                }
                await vault.process(log, text => {
                    const current = this.articles.parseData(text);
                    const saved = current.articles.find((item: {url:string}) => item.url === article.url);
                    if (saved) {
                        if (result.url!==article.url) {saved.url=result.url;saved.title=result.title;}
                        for (const key of ['publish', 'content', 'image'] as const) saved[key] ||= result[key];
                        if (!saved.authors?.length && result.authors?.length) saved.authors=[...result.authors];
                        if (saved.image===result.image && !saved.imageCaption) saved.imageCaption = result.imageCaption;
                        if (result.status === 'forbidden' || result.status === '404') saved.status = result.status;
                    }
                    return this.articles.mergeArticles(JSON.stringify(current),[]).text;
                });
            }
        } finally {signal?.removeEventListener('abort',abort);this.crawlController = null;}
    }

    async importFeeds(progress?: Progress, signal?: AbortSignal) {
        const feeds = this.newsletter.feedUrls(this.settings.includeFeeds).filter(url=>!this.newsletter.isAuthorSource(url,this.settings.authorFeeds));
        if (!feeds.length) return 0;
        if (!this.dataReady) throw new Error(t('createFolderFirst'));
        const log = this.dataFile;
        const blocked = await this.readBlocked();
        if (signal?.aborted) throw new Error(t('newsletterCancelled'));
        const controller = this.crawlController = new AbortController();
        const abort=()=>controller.abort();
        signal?.addEventListener('abort',abort,{once:true});
        let added = 0, succeeded = 0, failed = 0, ignored = 0, duplicates = 0;
        const urls = new Map<string,Omit<Article,'id'>>(), titles = new Map<string,Omit<Article,'id'>>();
        const remember = (article: Omit<Article,'id'>) => {
            const keys = this.articles.articleKeys(article);
            urls.set(keys.urlKey,article);
            titles.set(keys.titleKey,article);
        };
        try {
            const data=this.articles.parseData(await this.app.vault.read(log));
            const hash=(url: string)=>createHash('sha256').update(this.articles.articleKeys({url,title:''}).urlKey).digest('hex');
            const filters=createHash('sha256').update(JSON.stringify([this.settings.excludedSources,this.settings.authorFeeds])).digest('hex');
            const stored=record(data.rssSeen);
            const seen=new Set<string>(stored.filters===filters && Array.isArray(stored.urls)
                ? stored.urls.filter((value): value is string=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)) : []);
            for (const article of data.articles) {
                remember(article);
                if (article.content || article.status || article.usedAt) seen.add(hash(article.url));
            }
            const accept=(entry: Pick<FeedEntry,'url'>) => {
                const url=this.articles.articleUrl(entry.url);
                if (!url) {ignored++;return false;}
                if (seen.has(hash(url))) {duplicates++;return false;}
                return true;
            };
            for (const url of feeds) {
                if (this.disposed || controller.signal.aborted) throw new Error(t('newsletterCancelled'));
                progress?.(t('readingIncludeFeed',{source:new URL(url).hostname}));
                let entries: FeedEntry[];
                try {
                    const response = await generation.requestWithSignal({url,throw:false},this.request,controller.signal);
                    if (response.status!==200) throw new Error(t('newsletterFeedFailed'));
                    entries = this.newsletter.readFeed(response.text,Infinity,url,accept);
                } catch (caught) {
                    if (this.disposed || controller.signal.aborted) throw new Error(t('newsletterCancelled'));
                    failed++;
                    progress?.(t('includeFeedError',{url,error:errorOf(caught).message}));
                    continue;
                }
                if (this.disposed || controller.signal.aborted) throw new Error(t('newsletterCancelled'));
                const incoming: Omit<Article,'id'>[] = [];
                for (const entry of entries) {
                    if (!accept(entry)) continue;
                    seen.add(hash(entry.url));
                    const article = this.articles.feedArticles([entry],url,this.newsletter.day())[0];
                    if (!article || this.articles.isExcluded(article,this.settings.excludedSources)
                        || this.newsletter.isAuthorSource(article.url,this.settings.authorFeeds)) continue;
                    const keys = this.articles.articleKeys(article);
                    const known = urls.get(keys.urlKey) ?? titles.get(keys.titleKey);
                    if (known) {
                        duplicates++;
                        urls.set(keys.urlKey,known);
                        titles.set(keys.titleKey,known);
                        if (known.content || known.status || !entry.html) continue;
                    }
                    if (this.crawler.isBlocked(article.url,blocked)) article.status='forbidden';
                    article.authors=entry.authors || [];
                    if (!article.status && entry.html) {
                        const extracted=this.crawler.extractPage(entry.html,article.url);
                        if (extracted.content && !extracted.blocked) {
                            article.content=extracted.content;
                            article.image=extracted.image || '';
                            article.imageCaption=extracted.imageCaption;
                            if (extracted.authors?.length) article.authors=extracted.authors;
                        }
                    }
                    if (known) {
                        // Enrich the existing identity when feeds syndicate the same title at another URL.
                        article.url=known.url;
                        article.title=known.title;
                        Object.assign(known,{content:article.content});
                    } else remember(article);
                    incoming.push(article);
                }
                const rssSeen={filters,urls:[...seen]};
                if (incoming.length || JSON.stringify(rssSeen)!==JSON.stringify(stored)) {
                    let count=0;
                    await this.app.vault.process(log,text=>{
                        const result=incoming.length ? this.articles.mergeArticles(text,incoming) : {text,count:0};
                        count=result.count;
                        const current=this.articles.parseData(result.text);
                        current.rssSeen=rssSeen;
                        return JSON.stringify(current,null,2)+'\n';
                    });
                    added += count;
                    Object.assign(stored,rssSeen);
                }
                if (this.disposed || controller.signal.aborted) throw new Error(t('newsletterCancelled'));
                succeeded++;
            }
            progress?.(t('includeFeedsSummary',{succeeded,failed,added,ignored,duplicates}));
            return added;
        } finally {signal?.removeEventListener('abort',abort);if (this.crawlController===controller) this.crawlController=null;}
    }

    async importUnread(progress?: Progress, signal?: AbortSignal) {
        if (signal?.aborted) throw new Error(t('newsletterCancelled'));
        if (!this.dataReady) throw new Error(t('createFolderFirst'));
        const configured = !!(this.account?.email && this.settings.labelId);
        const reconnect = configured && !this.isConnected;
        if (reconnect) {
            progress?.(t('finishInBrowser'));
            await this.connect();
            if (this.disposed) throw new Error(t('pluginDisabled'));
        }
        try { return await this.collectUnread(progress,signal); }
        catch (caught) {
            if (!configured || reconnect || this.disposed || signal?.aborted || errorOf(caught).code !== 'AUTH_REQUIRED') throw caught;
            progress?.(t('finishInBrowser'));
            await this.connect();
            if (this.disposed) throw new Error(t('pluginDisabled'));
            return this.collectUnread(progress,signal);
        }
    }

    private async collectUnread(progress?: Progress, signal?: AbortSignal) {
        const check=()=>{
            if (this.disposed) throw new Error(t('pluginDisabled'));
            if (signal?.aborted) throw new Error(t('newsletterCancelled'));
        };
        check();
        if (this.isConnected && !this.settings.labelId) throw new Error(t('gmailLabelRequired'));
        const client=this.isConnected && this.settings.labelId ? this.client : null;
        if (!client && !this.settings.includeFeeds.trim()) throw new Error(this.isConnected ? t('connectAndChooseLabel') : t('connectToRun'));
        const log = this.dataFile;
        await this.app.vault.process(log,text=>this.articles.withIds(text));
        const labelId = this.settings.labelId;
        const keepUnread = this.settings.keepUnread;
        const blocked = await this.readBlocked();
        let added = 0, links = 0, skipped = 0, feedLinks = 0;
        let feedSummary = '';
        try {
            check();
            if (client) for await (const id of client.unreadMessages(labelId,signal)) {
                check();
                const message = await client.message(id);
                check();
                if (!message.labelIds.includes('UNREAD') || !message.labelIds.includes(labelId)) continue;
                const entry = this.articles.messageArticles(message)
                    .filter(article => !this.articles.isExcluded(article, this.settings.excludedSources) && !this.newsletter.isAuthorSource(article.url,this.settings.authorFeeds))
                    .map(article=>this.crawler.isBlocked(article.url,blocked) ? {...article,status:'forbidden'} : article);
                check();
                let result!: ReturnType<typeof articles.mergeArticles>;
                await this.app.vault.process(log, current => {
                    check();
                    result = this.articles.mergeArticles(current, entry);
                    return result.text;
                });
                if (result.added) { added++; links += result.count; } else skipped++;
                check();
                if (!keepUnread) await client.markRead(id);
                check();
                progress?.(t('importProgress', { added, links }));
            }
            check();
            feedLinks = await this.importFeeds(message=>{feedSummary=message;progress?.(message);},signal);
            check();
            await this.crawlArticles(progress,signal);
            check();
        } catch (caught) {
            const error = errorOf(caught);
            if (error.code === 'AUTH_REQUIRED') this.authorizationRequired = true;
            const failure = new Error(t('importFailed', { error: error.message, added }));
            Object.assign(failure, {code:error.code});
            throw failure;
        }
        return [client ? t('importComplete', { added, links, skipped, path: log.path }) : '',
            this.settings.includeFeeds.trim() ? t('includeFeedsComplete',{count:feedLinks}) : '',feedSummary].filter(Boolean).join('\n');
    }

    async readAuthorFeeds(signal: AbortSignal) {
        const posts: ReturnType<typeof newsletter.readFeed> = [];
        for (const url of this.newsletter.feedUrls(this.settings.authorFeeds)) {
            const response = await generation.requestWithSignal({url,throw:false},this.request,signal);
            if (this.disposed || signal.aborted) throw new Error(t('newsletterCancelled'));
            if (response.status!==200) throw new Error(t('newsletterFeedFailed'));
            posts.push(...this.newsletter.readFeed(response.text,5,url).map(entry=>{const post={...entry};delete post.html;return post;}));
        }
        return [...new Map(posts.map(post=>[post.url || post.title,post])).values()];
    }

    async readPrompt(file: PromptDefinition['file']) {
        const custom=this.settings.newsletters.find(profile=>profile.id===this.settings.activeNewsletter)?.prompts;
        if (custom && Object.hasOwn(custom,file)) return custom[file];
        const path=this.manifest.dir+(file==='newsletter.md' ? '/models/' : '/prompts/')+file;
        const adapter=this.app.vault.adapter;
        return await adapter.exists(path) ? adapter.read(path) : file==='newsletter.md' ? newsletterTemplate : prompts[file];
    }

    async savePrompt(file: PromptDefinition['file'], text: string, original: string, newsletterId=this.settings.activeNewsletter) {
        if (this.busy || this.aiController) throw new Error(t('promptBusy'));
        if (newsletterId!==this.settings.activeNewsletter) throw new Error(t('promptChanged'));
        if (!text.trim()) throw new Error(file==='newsletter.md' ? t('newsletterTemplateInvalid') : t('newsletterPromptEmpty',{file}));
        const language=this.settings.newsletterLanguage;
        switch (file) {
            case 'titres.md': this.newsletter.titleRequest(text,[],language); break;
            case 'sélection.md': this.newsletter.selectionRequest(text,[],language,'',[],[],this.settings.commentedArticles); break;
            case 'writer.md': this.newsletter.writerRequest(text,[],[],[],language,'',this.settings.commentedArticles); break;
            case 'publisher.md': this.newsletter.publisherRequest(text,[],language); break;
            case 'bref.md': this.newsletter.briefRequest(text,[],language); break;
            case 'rewriter.md': this.newsletter.renderPrompt(text,{language,AuthorFeed:'[]',recentPosts:'[]'}); break;
            case 'correction.md': this.newsletter.renderPrompt(text,{language,newsletter:'',paragraphs:'[]',articles:'[]',required:'[]',preferred:'[]',previousNewsletters:'[]'}); break;
            case 'image.md': this.newsletter.renderPrompt(text,{language}); break;
            case 'newsletter.md':
                this.newsletter.renderNewsletter(text,{title:'Title',chapeau:'Introduction',paragraphs:['Article'],image:null,
                    used:['https://example.com/article'],discard:[]},[{title:'Brief title',url:'https://example.com/brief'}]);
                break;
        }
        if (await this.readPrompt(file)!==original || newsletterId!==this.settings.activeNewsletter) throw new Error(t('promptChanged'));
        if (this.busy || this.aiController) throw new Error(t('promptBusy'));
        const profile=this.settings.newsletters.find(item=>item.id===newsletterId)!;
        this.busy=true;
        try {
            if (profile.prompts) {
                const next={...this.settings,newsletters:this.newsletters.map(item=>item.id===newsletterId ? {...item,prompts:{...item.prompts,[file]:text}} : item)};
                await this.saveData(next);
                this.settings.newsletters=next.newsletters;
            } else {
                const folder=this.manifest.dir+(file==='newsletter.md' ? '/models' : '/prompts');
                const adapter=this.app.vault.adapter;
                if (!await adapter.exists(folder)) await adapter.mkdir(folder);
                await adapter.write(folder+'/'+file,text);
            }
        } finally {this.busy=false;}
    }

    async reviseNewsletter(file: TFile, progress?: Progress) {
        const controller=this.aiController=new AbortController();
        const check=()=>{if (this.disposed || controller.signal.aborted) throw new Error(t('newsletterCancelled'));};
        try {
            const vault=this.app.vault,log=this.dataFile,day=this.newsletter.day();
            const original=await vault.read(file),data=await vault.read(log),articles=this.articles.parseData(data).articles;
            check();
            const edition=revision.readEdition(original,articles);
            const selectionPath=this.settings.outputFolder+'/selection-text-machine-'+day+'.json';
            const selectionFile=vault.getAbstractFileByPath(selectionPath);
            const saved=selectionFile instanceof TFile ? record(JSON.parse(await vault.read(selectionFile))) : {};
            const urls=(value: unknown)=>Array.isArray(value) ? value.filter((url): url is string=>typeof url==='string' && !!this.articles.articleUrl(url)) : [];
            const excludedUrls=[...new Set([...this.newsletter.struckArticles([original]),...urls(saved.excluded)])];
            const excludedKeys=new Set(excludedUrls.map(revision.citationKey));
            const excluded=new Set(articles.filter(article=>excludedKeys.has(revision.citationKey(article.url))).map(article=>article.id));
            const markedPreferred=this.newsletter.emphasizedArticles([original]).filter(url=>!excludedKeys.has(revision.citationKey(url)));
            const preferredUrls=[...new Set([...markedPreferred,...urls(saved.preferred)])]
                .filter(url=>!excludedKeys.has(revision.citationKey(url)));
            const mainIds=new Set(edition.paragraphs.flatMap(paragraph=>paragraph.ids));
            const required=edition.paragraphs.filter(paragraph=>paragraph.struck.length || paragraph.ids.some(id=>excluded.has(id))).map(paragraph=>paragraph.index);
            const replacements=new Set(edition.paragraphs.filter(paragraph=>required.includes(paragraph.index)).flatMap(paragraph=>paragraph.ids.filter(id=>excluded.has(id)))).size;
            const folder=vault.getAbstractFileByPath(this.settings.outputFolder);
            if (!(folder instanceof TFolder)) throw new Error(t('createFolderFirst'));
            const previous=await Promise.all(folder.children.filter((note): note is TFile=>note instanceof TFile
                && /^text-machine-\d{4}-\d{2}-\d{2}(?:-\d+)?\.md$/.test(note.name) && note.name.slice('text-machine-'.length,'text-machine-'.length+10)<day)
                .map(async note=>({name:note.name,content:await vault.read(note)})));
            const published=new Set(this.articles.extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:previous.map(note=>note.content).join('\n')}]}).map(link=>revision.citationKey(link.url)));
            const lastEdition=previous.map(note=>note.name.slice('text-machine-'.length,'text-machine-'.length+10)).sort().pop() || '';
            const available=this.newsletter.availableArticles(data,this.settings.excludedSources,day,[original],lastEdition,published)
                .filter(article=>!excluded.has(article.id) && !this.newsletter.isAuthorSource(article.url,this.settings.authorFeeds,[]));
            const preferred=preferredUrls.flatMap(url=>articles.filter(article=>revision.citationKey(article.url)===revision.citationKey(url)
                && article.status==='' && article.content.trim() && (mainIds.has(article.id) || available.some(item=>item.id===article.id))));
            const preferredIds=new Set(preferred.map(article=>article.id));
            const priorityChanged=preferred.length>0 && (markedPreferred.length>0 || !edition.paragraphs[0].ids.includes(preferred[0].id));
            for (const url of preferredUrls) {
                if (!preferred.some(article=>revision.citationKey(article.url)===revision.citationKey(url)))
                    throw new Error(t('preferredArticleUnavailable',{title:url}));
            }
            const briefIds=new Set([...revision.sourceIds(original,articles).filter(id=>!mainIds.has(id)),...(Array.isArray(record(saved.selection).brief) ? record(saved.selection).brief as number[] : [])]);
            const discarded=new Set(Array.isArray(record(saved.selection).discard) ? record(saved.selection).discard as number[] : []);
            const alternatives=available.filter(article=>!mainIds.has(article.id) && (!discarded.has(article.id) || preferredIds.has(article.id)));
            const curated=alternatives.filter(article=>briefIds.has(article.id) || preferredIds.has(article.id));
            const candidates=!replacements && preferred.every(article=>mainIds.has(article.id)) ? [] : curated.length>=replacements ? curated : alternatives;
            const sources=[...articles.filter(article=>mainIds.has(article.id) && !excluded.has(article.id)),...candidates];
            if (candidates.length<replacements) throw new Error(t('revisionNoReplacement'));
            const language=this.settings.newsletterLanguage.trim() || 'français';
            let connection: Connection | undefined;
            const respond=async(request: {system: string;input: string;schema?: object})=>{
                check();
                if (!connection) {
                    connection=this.getAIConnection();
                    const provider=connection.provider==='claude-code' ? 'Claude Code' : connection.provider==='codex' ? 'Codex' : connection.provider==='anthropic' ? 'Anthropic' : connection.baseUrl ? t('aiLocalServer') : 'OpenAI';
                    progress?.('',false,false,provider+' · '+(connection.model || t('aiDefaultCliModel')));
                }
                const response=await this.generateRequest(request,connection,controller.signal,progress);
                check();return response;
            };
            progress?.(t('newsletterRewriting'));
            const annotations=revision.sourceIds(original,articles).some(id=>excluded.has(id)) || preferred.length>0 || edition.titleStruck || edition.chapeauStruck || edition.chapeau<0;
            const bodyUnchanged=annotations && !required.length && preferred.every(article=>mainIds.has(article.id));
            const correction=bodyUnchanged ? {changes:[]} : revision.parseCorrection(
                await respond(revision.correctionRequest(await this.readPrompt('correction.md'),original,edition,sources,required,preferred.map(article=>article.id),language,previous)),
                edition,articles,required,preferred.map(article=>article.id),excluded,new Set(sources.map(article=>article.id)));
            this.newsletter.assertNoAuthorSources(correction.changes.map(change=>change.text),this.settings.authorFeeds,[]);
            const result=revision.applyCorrection(edition,correction.changes,articles,excluded,language,this.settings.imageMode==='extracted',preferred);
            if (result.main.length<this.settings.commentedArticles)
                throw new Error(t('newsletterNotEnoughRelevantSources',{count:result.main.length,minimum:this.settings.commentedArticles}));
            const first=correction.changes.find(change=>change.index===0);
            const replacedOpening=first?.articleId!=null && !edition.paragraphs[0].ids.includes(first.articleId);
            if (priorityChanged || replacedOpening || edition.titleStruck || edition.chapeauStruck || edition.chapeau<0) {
                const opening=revision.readEdition(result.parts.join(''),articles),lead=opening.paragraphs[0];
                progress?.(t('newsletterPublishing'));
                const request=this.newsletter.publisherRequest(await this.readPrompt('publisher.md'),[lead.text],language,preferred);
                const retained: Record<string,string>={};
                if (!priorityChanged && !replacedOpening) {
                    if (!edition.titleStruck) retained.title=opening.parts[opening.title].replace(/^#\s+/,'');
                    if (!edition.chapeauStruck && opening.chapeau>=0) retained.chapeau=opening.parts[opening.chapeau].trim().replace(/^\*|\*$/g,'');
                    if (!edition.titleStruck || !edition.chapeauStruck) retained.firstParagraph=lead.text;
                }
                if (Object.keys(retained).length) request.system+='\n\n'+t('publicationRetainFields')+'\n'+JSON.stringify(retained);
                const protectedText=edition.paragraphs.filter(paragraph=>paragraph.struck.length && paragraph.ids.some(id=>lead.ids.includes(id))
                    && !paragraph.ids.some(id=>excluded.has(id))).flatMap(paragraph=>revision.retainedText(paragraph).map(text=>text.trim()).filter(Boolean));
                if (protectedText.length) request.system+='\n\n'+t('publicationPreserve')+'\n'+JSON.stringify(protectedText);
                let header;
                try {header=this.newsletter.parsePublisher(await respond(request),lead.text);}
                catch (caught) {
                    if (errorOf(caught).code!=='CHAPEAU_TOO_LONG') throw caught;
                    progress?.(t('newsletterShorteningChapeau'));
                    header=this.newsletter.parsePublisher(await respond({...request,system:request.system+'\n\n'+t('publicationShorten')}),lead.text);
                }
                if (Object.entries(retained).some(([field,text])=>header[field as keyof typeof header]!==text)) throw new Error(t('revisionInvalid'));
                if (protectedText.some(text=>!header.firstParagraph.includes(text))) throw new Error(t('revisionInvalid'));
                this.newsletter.assertNoAuthorSources([header.title,header.chapeau,header.firstParagraph],this.settings.authorFeeds,[]);
                const escape=(text: string)=>correctNewsletterPunctuation(text,language).replace(/[\r\n]+/g,' ').replace(/[\\`*_[\]<>]/g,'\\$&');
                if (priorityChanged || replacedOpening || edition.titleStruck) opening.parts[opening.title]='# '+escape(header.title);
                if (priorityChanged || replacedOpening || edition.chapeauStruck || opening.chapeau<0) {
                    const chapeau='*'+escape(header.chapeau)+'*';
                    if (opening.chapeau>=0) opening.parts[opening.chapeau]=chapeau;
                    else opening.parts[opening.title]+='\n\n'+chapeau;
                }
                if (priorityChanged || replacedOpening || (edition.titleStruck && edition.chapeauStruck)) opening.parts[lead.part]=correctNewsletterPunctuation(header.firstParagraph,language);
                result.parts=opening.parts;
            }
            if (result.demoted.length) {
                const brief=this.newsletter.parseBrief(await respond(this.newsletter.briefRequest(await this.readPrompt('bref.md'),result.demoted,language,previous)),result.demoted);
                revision.appendBrief(result.parts,brief,revision.readEdition(result.parts.join(''),articles).paragraphs.at(-1)!.part);
            }
            const markdown=result.parts.join('');
            check();
            if (vault.getAbstractFileByPath(file.path)!==file) throw new Error(t('revisionChanged'));
            await vault.process(file,current=>{
                if (current!==original) throw new Error(t('revisionChanged'));
                return markdown;
            });
            const cited=new Set(revision.sourceIds(markdown,articles));
            const snapshot=articles.filter(article=>cited.has(article.id) || mainIds.has(article.id) || excluded.has(article.id));
            try {await vault.process(log,current=>this.newsletter.applyStatuses(current,snapshot,{used:articles.filter(article=>cited.has(article.id) || excluded.has(article.id)).map(article=>article.url),discard:[]},day));}
            catch {throw new Error(t('newsletterStatusFailed',{path:file.path}));}
            const selection=JSON.stringify({key:'revision',excluded:excludedUrls,preferred:preferredUrls,selection:{selected:result.main.map(article=>article.id),
                brief:[...cited].filter(id=>!result.main.some(article=>article.id===id)),discard:[]}},null,2)+'\n';
            if (selectionFile instanceof TFile) await vault.modify(selectionFile,selection);
            else if (!selectionFile) await vault.create(selectionPath,selection);
            try {await this.app.workspace.getLeaf(false).openFile(file);}
            catch {new Notice(t('newsletterCreated',{path:file.path}));}
            return file;
        } finally {if (this.aiController===controller) this.aiController=null;}
    }

    async writeNewsletter(progress?: Progress, testWriting=false, freshSelection=false) {
        if (!this.dataReady) throw new Error(t('createFolderFirst'));
        if (testWriting && !this.settings.debug) throw new Error(t('testWritingDebugOnly'));
        const vault = this.app.vault;
        const log = this.dataFile;
        const day = this.newsletter.day();
        const editionName=(testWriting ? 'brouillon-test-' : '')+'text-machine-'+day;
        const path=this.settings.outputFolder+'/'+editionName+'.md';
        const imageMode=testWriting ? 'none' : this.settings.imageMode;
        const commentedArticles=this.settings.commentedArticles;
        const language = this.settings.newsletterLanguage.trim() || 'français';
        let connection: ReturnType<typeof ai.getConnection> | undefined;
        let preferred: Article[]=[];
        const folder = vault.getAbstractFileByPath(this.settings.outputFolder);
        if (!(folder instanceof TFolder)) throw new Error(t('createFolderFirst'));
        const notes = folder.children.filter((file): file is TFile => file instanceof TFile && /^text-machine-\d{4}-\d{2}-\d{2}(?:-\d+)?\.md$/.test(file.name));
        const lastEdition=notes.map(file=>file.name.slice('text-machine-'.length,'text-machine-'.length+10)).filter(date=>date<day).sort().pop() || '';
        const todayNotes = await Promise.all(notes.filter(file=>file.name.startsWith('text-machine-'+day)).map(file=>vault.read(file)));
        const historyNotes=notes.filter(file=>{
            const date=file.name.slice('text-machine-'.length,'text-machine-'.length+10);
            return date<day || (testWriting && date===day);
        })
            .sort((a,b)=>testWriting ? b.name.localeCompare(a.name) : b.stat.mtime-a.stat.mtime);
        const publicationHistory=await Promise.all(historyNotes.map(async file=>({name:file.name,content:await vault.read(file)})));
        const links=this.articles.extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:publicationHistory.map(note=>note.content).join('\n')}]});
        const citationKey=(url: string)=>this.articles.articleKeys({url:this.newsletter.citationUrl(url),title:''}).urlKey;
        const published=new Set(links.map(link=>citationKey(link.url)));
        const selectionPath=this.settings.outputFolder+'/selection-'+editionName+'.json';
        const savedSelection=vault.getAbstractFileByPath(selectionPath);
        const saved=savedSelection instanceof TFile ? record(JSON.parse(await vault.read(savedSelection))) : {};
        const earlierCorrections=await Promise.all(folder.children.filter((file): file is TFile=>file instanceof TFile
            && /^selection-text-machine-\d{4}-\d{2}-\d{2}\.json$/.test(file.name) && file.path!==selectionPath)
            .map(async file=>record(JSON.parse(await vault.read(file))).excluded));
        const current=vault.getAbstractFileByPath(path);
        const corrections=[...todayNotes,...(testWriting && current instanceof TFile ? [await vault.read(current)] : [])];
        const excludedUrls=[...new Set([...this.newsletter.struckArticles(corrections),
            ...[saved.excluded,...earlierCorrections].flatMap(urls=>Array.isArray(urls)
                ? urls.filter((url): url is string=>typeof url==='string' && !!this.articles.articleUrl(url)) : [])])];
        const excluded=new Set(excludedUrls.map(citationKey));
        const preferredUrls=[...new Set([...this.newsletter.emphasizedArticles(corrections),
            ...(!freshSelection && Array.isArray(saved.preferred) ? saved.preferred.filter((url): url is string=>typeof url==='string' && !!this.articles.articleUrl(url)) : [])])]
            .filter(url=>!excluded.has(citationKey(url)));
        const preferredKeys=new Set(preferredUrls.map(citationKey));
        if (!testWriting) await vault.process(log,text=>{
            const normalized=this.articles.withIds(text);
            if (!excluded.size) return normalized;
            const data=this.articles.parseData(normalized);
            for (const article of data.articles) if (excluded.has(citationKey(article.url)) && !article.usedAt) article.usedAt=day;
            return JSON.stringify(data,null,2)+'\n';
        });
        let data = await vault.read(log);
        const excludedStories=this.articles.parseData(data).articles.filter(article=>excluded.has(citationKey(article.url)));
        let pending: Article[] = this.newsletter.availableArticles(data,this.settings.excludedSources,day,todayNotes,lastEdition,published);
        let brief: Article[] = this.newsletter.briefArticles(data,this.settings.excludedSources,day,lastEdition,published);
        pending=pending.filter(article=>!excluded.has(citationKey(article.url)));
        brief=brief.filter(article=>!excluded.has(citationKey(article.url)));
        let replay: ReturnType<typeof newsletter.parseSelection> | undefined;
        if (testWriting) {
            const file=folder.children.filter((file): file is TFile=>file instanceof TFile
                && /^selection-(?:test-)?text-machine-\d{4}-\d{2}-\d{2}\.json$/.test(file.name))
                .sort((a,b)=>b.stat.mtime-a.stat.mtime)[0];
            if (!file) throw new Error(t('testWritingNoSelection'));
            const ids=record(record(JSON.parse(await vault.read(file))).selection).selected;
            if (!Array.isArray(ids) || !ids.length || ids.some(id=>!Number.isSafeInteger(id)) || new Set(ids).size!==ids.length)
                throw new Error(t('newsletterSelectionInvalid'));
            const articles=this.articles.parseData(data).articles;
            pending=ids.flatMap(id=>{
                const article=articles.find(article=>article.id===id);
                if (!article) throw new Error(t('newsletterSelectionInvalid'));
                return article.status==='' && article.content.trim() && !excluded.has(citationKey(article.url)) ? [article] : [];
            });
            brief=[];
            replay={selected:pending,brief:[],discard:[]};
        }

        if (!pending.length && !brief.length) {new Notice(t('newsletterNoArticles'));return null;}
        const template = await this.readPrompt('newsletter.md');
        if (!template.trim()) throw new Error(t('newsletterTemplateInvalid'));
        const controller = this.aiController = new AbortController();
        const check = () => {if (this.disposed || controller.signal.aborted) throw new Error(t('newsletterCancelled'));};
        let draftSources: Article[]=[];
        let draftStage=t('newsletterDraftAvailable');
        let draftSummary='';
        const minimumError=(message: string)=>Object.assign(new Error(message),{code:'RP_ARTICLE_MINIMUM'});
        const saveSourceDraft=async(reason: string)=>{
            check();
            const draftPath=this.settings.outputFolder+'/brouillon-sources-'+(testWriting ? 'test-' : '')+day+'.md';
            const list=(sources: Article[])=>[...new Map(sources.map(article=>[article.id,article])).values()].map(article=>{
                const title=this.articles.articleTitle(article).replace(/\s+/g,' ').replace(/[\\[\]|]/g,'\\$&');
                const url=article.url.replace(/[<>\s]/g,character=>encodeURIComponent(character));
                const status=article.status==='' && article.content.trim() ? t('newsletterSourceFullText') : t('newsletterSourcePartialText');
                return `- [${title}](<${url}>) — ${status}`;
            }).join('\n');
            const sections=[`> ${draftStage} : ${reason}`,...(draftSummary ? ['> '+draftSummary] : []),`## ${t('newsletterDraftMainSources')}`,list(draftSources) || t('newsletterNoArticles')];
            const markdown=sections.join('\n\n');
            let draft: TFile;
            try {
                const existing=vault.getAbstractFileByPath(draftPath);
                if (existing instanceof TFile) {await vault.modify(existing,markdown+'\n');draft=existing;}
                else if (!existing) draft=await vault.create(draftPath,markdown+'\n');
                else throw new Error();
            } catch {throw new Error(t('newsletterSourcesDraftFailed',{path:draftPath}));}
            check();
            try {await this.app.workspace.getLeaf(false).openFile(draft);this.runDialog?.close();}
            catch {new Notice(t('newsletterSourcesDraftSaved',{path:draftPath}));}
        };
        const saveSnapshot = async (name: string, text: string) => {
            check();
            if (!testWriting) return;
            const path=this.settings.outputFolder+'/'+name+'-test-'+day+'.md';
            const file=vault.getAbstractFileByPath(path);
            try {
                if (file instanceof TFile) await vault.modify(file,text.trim()+'\n');
                else if (!file) await vault.create(path,text.trim()+'\n');
                else throw new Error();
            } catch {throw new Error(t('newsletterSnapshotFailed',{path}));}
            check();
        };
        const readPrompt = async (name: PromptName) => {
            const prompt=await this.readPrompt(name);
            if (!prompt.trim()) throw new Error(t('newsletterPromptEmpty',{file:name}));
            return prompt;
        };
        const respond = async (request: {system: string; input: string; schema?: object}, feedback?: Progress) => {
            if (!connection) {
                connection = this.getAIConnection();
                const provider = connection.provider==='claude-code' ? 'Claude Code' : connection.provider==='codex' ? 'Codex' : connection.provider==='anthropic' ? 'Anthropic' : connection.baseUrl ? t('aiLocalServer') : 'OpenAI';
                progress?.('',false,false,provider+' · '+(connection.model || t('aiDefaultCliModel')));
            }
            const report: Progress = (message,stream,reset,model) => {
                if (model) progress?.(message,stream,reset,model);
                else feedback?.(message,stream,reset);
            };
            const response=await this.generateRequest(request,connection,controller.signal,report);
            check();
            return response;
        };
        const publication=async <T>(request: Parameters<typeof respond>[0], parse: (text: string)=>T): Promise<T>=>{
            try {return parse(await respond(request,progress));}
            catch (caught) {
                if (errorOf(caught).code!=='CHAPEAU_TOO_LONG') throw caught;
                progress?.(t('newsletterShorteningChapeau'));
                return parse(await respond({...request,system:request.system+'\n\n'+t('publicationShorten')},progress));
            }
        };
        try {
            const result: newsletter.Newsletter = {title:'',chapeau:'',paragraphs:[],image:null,used:[],discard:[]};
            const unreadPreferences=this.articles.parseData(data).articles.filter(article=>preferredKeys.has(citationKey(article.url)) && !article.content.trim());
            if (!testWriting && unreadPreferences.length) {
                const blocked=await this.readBlocked();
                for (const article of unreadPreferences) {
                    check();
                    if (article.status==='forbidden' && !this.articles.isPdf(article.url) && !this.articles.isExcluded(article,this.settings.excludedSources)
                        && !this.crawler.isBlocked(article.url,blocked)) {
                        progress?.(t('crawlingArticle',{url:article.url}));
                        let recovered: Article;
                        try {recovered=await this.crawler.crawl({...article,status:''},blocked,controller.signal,this.loadPage);}
                        catch {
                            check();
                            progress?.(t('preferredArticleUnavailable',{title:article.title}));
                            continue;
                        }
                        check();
                        if (recovered.content.trim() || recovered.status==='404') {
                            await vault.process(log,text=>{
                                check();
                                const current=this.articles.parseData(text);
                                const saved=current.articles.find(saved=>saved.id===article.id && saved.url===article.url);
                                if (saved && !saved.content.trim() && saved.status===article.status) Object.assign(saved,recovered,{usedAt:saved.usedAt});
                                return JSON.stringify(current,null,2)+'\n';
                            });
                            if (recovered.url!==article.url) {preferredUrls.push(recovered.url);preferredKeys.add(citationKey(recovered.url));}
                        }
                        if (!recovered.content.trim()) progress?.(t('preferredArticleUnavailable',{title:article.title}));
                    } else progress?.(t('preferredArticleUnavailable',{title:article.title}));
                }
                data=await vault.read(log);
                pending=this.newsletter.availableArticles(data,this.settings.excludedSources,day,todayNotes,lastEdition,published).filter(article=>!excluded.has(citationKey(article.url)));
                brief=this.newsletter.briefArticles(data,this.settings.excludedSources,day,lastEdition,published).filter(article=>!excluded.has(citationKey(article.url)));
            }
            const authorPosts=testWriting ? [] : await this.readAuthorFeeds(controller.signal);
            pending=pending.filter(article=>!this.newsletter.isAuthorSource(article.url,this.settings.authorFeeds,authorPosts));
            brief=brief.filter(article=>!this.newsletter.isAuthorSource(article.url,this.settings.authorFeeds,authorPosts));
            draftSources=[...pending];
            if (!pending.length && !brief.length) {new Notice(t('newsletterNoArticles'));return null;}
            progress?.(t('newsletterSourcePool',{count:pending.length}));
            if (pending.length<commentedArticles)
                throw minimumError(t('newsletterNotEnoughSources',{count:pending.length,minimum:commentedArticles}));
            const prompt=await readPrompt('writer.md');
            const selectionTemplate=testWriting ? '' : await readPrompt('sélection.md');
            const titleTemplate=testWriting ? '' : await readPrompt('titres.md');
            const previous=[prompt,selectionTemplate].some(text=>/\{\{\s*previousNewsletters\s*\}\}/.test(text))
                ? publicationHistory : [];
            const selectionKey=()=>createHash('sha256').update(JSON.stringify([
                'editorial-priorities',day,language,commentedArticles,selectionTemplate,titleTemplate,this.settings.referenceSources,previous,authorPosts,preferredUrls,
                excludedStories.map(({title,url,content})=>({title,url,content})),
                [...pending,...brief].map(({id,url,title,status,content,publish,authors,source})=>({id,url,title,status,content,publish,authors,source})).sort((a,b)=>a.id-b.id),
            ])).digest('hex');
            let selection: ReturnType<typeof newsletter.parseSelection> | undefined=replay;
            if (!freshSelection && !selection && savedSelection instanceof TFile) {
                if (saved.key===selectionKey()) selection=this.newsletter.parseSelection(JSON.stringify(saved.selection),pending);
            }
            draftStage=t('promptTitles');
            draftSummary=t('newsletterSourcePool',{count:pending.length});
            const rejected=selection ? new Set<number>() : await this.filterTitles([...pending,...brief].filter(article=>!preferredKeys.has(citationKey(article.url))),controller.signal,progress);
            pending=pending.filter(article=>!rejected.has(article.id));
            brief=brief.filter(article=>!rejected.has(article.id));
            draftSources=[...pending];
            check();
            if (pending.length<commentedArticles)
                throw minimumError(t('newsletterNotEnoughRelevantSources',{count:pending.length,minimum:commentedArticles}));
            if (pending.length) {
                preferred=preferredUrls.flatMap(url=>pending.filter(article=>citationKey(article.url)===citationKey(url)));
                progress?.(t('newsletterReadingContext'));
                check();
                const select=async(correction = '')=>this.newsletter.prioritizeReferences(await this.newsletter.selectArticles(pending,articles=>{
                    const request=this.newsletter.selectionRequest(selectionTemplate,articles,language,this.settings.referenceSources,previous,authorPosts,commentedArticles,excludedStories,preferred.filter(article=>articles.includes(article)));
                    if (correction) request.system+='\n\n'+correction;
                    return request;
                },respond,progress),this.settings.referenceSources,preferred,commentedArticles);
                draftStage=t('promptSelection');
                progress?.(selection ? t('newsletterReusingSelection') : t('newsletterSelecting'));
                selection ||= await select();
                draftSources=[...selection.selected];
                if (selection.selected.length && this.newsletter.publicationCount(selection.selected)<2) {
                    if (testWriting) throw minimumError(t('newsletterMultiplePublications'));
                    if (this.newsletter.publicationCount(pending)<2) throw minimumError(t('newsletterMultiplePublications'));
                    progress?.(t('newsletterReselectingSources'));
                    selection=await select(t('selectionMultiplePublications'));
                    draftSources=[...selection.selected];
                    if (selection.selected.length && this.newsletter.publicationCount(selection.selected)<2) throw minimumError(t('newsletterMultiplePublications'));
                }
                draftSummary=t('newsletterSelectionSummary',{total:pending.length,selected:selection.selected.length,brief:selection.brief.length,discard:selection.discard.length});
                progress?.(draftSummary);
                if (selection.selected.length<commentedArticles)
                    throw minimumError(t('newsletterNotEnoughRelevantSources',{count:selection.selected.length,minimum:commentedArticles}));
                const selectionText=JSON.stringify({key:selectionKey(),excluded:excludedUrls,preferred:preferredUrls,selection:{
                    selected:selection.selected.map(article=>article.id),brief:selection.brief.map(article=>article.id),discard:selection.discard,
                }},null,2)+'\n';
                result.discard=selection.discard.map((id: number)=>pending.find(article=>article.id===id)!.url);
                brief.push(...selection.brief);
                if (selection.selected.length) {
                    draftStage=t('promptWriter');
                    progress?.(t('newsletterWriting'));
                    const request=this.newsletter.writerRequest(prompt,selection.selected,previous,authorPosts || [],language,this.settings.referenceSources,commentedArticles,preferred);
                    let editorial;
                    try {editorial=this.newsletter.parseWriter(await respond(request,progress),selection.selected,commentedArticles);}
                    catch (caught) {
                        if (errorOf(caught).code!=='RP_TOO_FEW_SOURCES') throw caught;
                        progress?.(t('newsletterExpandingReview'));
                        editorial=this.newsletter.parseWriter(await respond({...request,system:request.system+'\n\n'+t('writerMultiplePublications')},progress),selection.selected,commentedArticles);
                    }
                    result.paragraphs=editorial.paragraphs;
                    result.used=editorial.used.map(article=>article.url);
                    if (result.used.length) {
                        await saveSnapshot('brouillon',result.paragraphs.join('\n\n'));
                        await saveSnapshot('revision','> '+t('newsletterRevisionPending'));
                    }
                    this.newsletter.assertNoAuthorSources(result.paragraphs,this.settings.authorFeeds,authorPosts);
                    if (result.used.length && !testWriting) {
                        check();
                        if (savedSelection instanceof TFile) {
                            if (await vault.read(savedSelection)!==selectionText) await vault.modify(savedSelection,selectionText);
                        } else if (!savedSelection) await vault.create(selectionPath,selectionText);
                        else throw new Error(t('invalidDataFile'));
                        check();
                    }
                }
            }
            if (!result.used.length)
                throw minimumError(t('newsletterNotEnoughRelevantSources',{count:0,minimum:commentedArticles}));
            let translatedBrief = brief;
            if (brief.length) {
                progress?.(t('newsletterTranslatingBrief'));
                const prompt = await this.readPrompt('bref.md');
                const request = this.newsletter.briefRequest(prompt,brief,language,publicationHistory);
                const response = await respond(request);
                translatedBrief = this.newsletter.parseBrief(response,brief);
            }
            if (result.used.length && connection) {
                const original = result.paragraphs.join('\n\n');
                let revisedText=original, revisionError='';
                try {
                    const prompt = await this.readPrompt('rewriter.md');
                    if (!prompt.trim()) throw new Error(t('newsletterRewriterEmpty'));
                    const serializedPosts = JSON.stringify(authorPosts || []);
                    const system = this.newsletter.renderPrompt(prompt,{language,AuthorFeed:serializedPosts,recentPosts:serializedPosts});
                    progress?.(t('newsletterRewriting'));
                    const response = await respond(rewriteRequest(system,original),progress);
                    revisedText=response;
                    try {
                        const paragraphs=record(JSON.parse(response.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''))).paragraphs;
                        if (Array.isArray(paragraphs) && paragraphs.every((item: unknown)=>typeof item==='string')) revisedText=paragraphs.join('\n\n');
                    } catch { /* Preserve malformed responses for comparison. */ }
                    const revised=parseRewrite(original,response);
                    this.newsletter.assertNoAuthorSources(revised,this.settings.authorFeeds,authorPosts);
                    result.paragraphs = revised;
                } catch (caught) {
                    check();
                    revisionError=t('newsletterRewriteFallback',{reason:errorOf(caught).message});
                    progress?.(revisionError);
                    progress?.(original,true,true);
                }
                const fence='`'.repeat((revisedText.match(/`+/g) || []).reduce((length,run)=>Math.max(length,run.length+1),3));
                await saveSnapshot('revision',revisionError ? '> '+revisionError+'\n\n'+fence+'\n'+revisedText+'\n'+fence : revisedText);
            }
            if (result.used.length) {
                progress?.(t('newsletterPublishing'));
                result.paragraphs=this.newsletter.prioritizeParagraphs(result.paragraphs,preferred);
                const request=this.newsletter.publisherRequest(await readPrompt('publisher.md'),result.paragraphs,language,preferred);
                const published=await publication(request,text=>this.newsletter.parsePublisher(text,result.paragraphs[0]));
                this.newsletter.assertNoAuthorSources([published.title,published.chapeau,published.firstParagraph],this.settings.authorFeeds,authorPosts);
                result.title=published.title;
                result.chapeau=published.chapeau;
                result.paragraphs[0]=published.firstParagraph;
            }
            const illustrationName=editionName+'.png';
            if (imageMode==='extracted') {
                const used=pending.filter(article=>result.used.includes(article.url));
                const inserted=new Set<string>();
                result.paragraphImages=[];
                for (const [paragraph,text] of result.paragraphs.entries()) {
                    const links=this.articles.extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text}]});
                    for (const {url} of links) {
                        const article=used.find(article=>this.articles.articleKeys(article).urlKey===this.articles.articleKeys({url,title:''}).urlKey);
                        if (!article || inserted.has(article.url)) continue;
                        inserted.add(article.url);
                        progress?.(t('newsletterExtractingImage',{title:article.title}));
                        try {
                            let source=article.url;
                            let image=article.image ? {image:article.image,imageCaption:article.imageCaption || ''} : null;
                            if (!image?.imageCaption.trim()) {
                                try {
                                    const page=await this.loadPage(article.url,controller.signal,()=>false);
                                    check();
                                    if (page.status>=200 && page.status<300 && page.html) {
                                        const extracted=this.crawler.extractArticleImage(page.html,page.url,article.title);
                                        if (extracted) {image=extracted;source=this.articles.articleUrl(page.url) || article.url;}
                                    }
                                } catch {check();}
                            }
                            if (image) {
                                const target=new URL(image.image);
                                if (!['http:','https:'].includes(target.protocol) || target.username || target.password) throw new Error();
                                result.paragraphImages.push({paragraph,url:target.href,source,caption:image.imageCaption.trim() || this.crawler.imageSourceCaption(article.title,source)});
                            }
                            else progress?.(t('newsletterSourceImageMissing',{title:article.title}));
                        } catch {
                            check();
                            progress?.(t('newsletterSourceImageMissing',{title:article.title}));
                        }
                    }
                }
            }
            if (imageMode==='generated') {
                const existing=vault.getAbstractFileByPath(path);
                const previous=existing instanceof TFile ? await vault.read(existing) : '';
                let imageFile=[...previous.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]|!\[(?:\\.|[^\]\\])*\]\((?:<([^>]+)>|([^\s)]+))\)/g)]
                    .map(match=>{
                        try {return this.app.metadataCache.getFirstLinkpathDest(match[1] || decodeURIComponent(match[2] || match[3]),path);}
                        catch {return null;}
                    })
                    .find(file=>file instanceof TFile && file.name.startsWith(editionName) && file.extension==='png');
                if (imageFile) progress?.(t('newsletterReusingIllustration'));
                else {
                    progress?.(t('newsletterCreatingIllustration'));
                    const prompt=this.newsletter.renderPrompt(await readPrompt('image.md'),{language});
                    const context=JSON.stringify({title:result.title,chapeau:result.chapeau,paragraphs:result.paragraphs,
                        brief:result.used.length ? [] : translatedBrief.map(article=>article.title)});
                    const imageConnection=connection || this.getAIConnection();
                    const bytes=imageConnection.provider==='codex'
                        ? await this.codex.generateImage(await this.codex.findCodex(),prompt,context,imageConnection.model,controller.signal,progress,imageConnection.effort)
                        : await this.generateIllustration(imageConnection,prompt+'\n\n'+context,this.requestAI,controller.signal,progress);
                    check();
                    const generated=await this.createIllustration(bytes);
                    check();
                    // The note may not exist yet; its data file anchors Obsidian's relative attachment folder.
                    const imagePath=await this.app.fileManager.getAvailablePathForAttachment(illustrationName,log.path);
                    check();
                    imageFile=await vault.createBinary(imagePath,generated.data);
                    check();
                }
                const caption=result.title || t('newsletterBriefTitle');
                result.image={url:imageFile.path,source:'',caption,verified:true,generated:true,
                    markdown:'!'+this.app.fileManager.generateMarkdownLink(imageFile,path,undefined,caption)};
            }
            const markdown = correctNewsletterPunctuation(this.newsletter.renderNewsletter(template,result,translatedBrief),language);
            const sources=[...pending,...brief];
            const written=new Set(this.articles.extractLinks({payload:{},labelIds:[],bodies:[{type:'text/plain',text:markdown}]}).map(link=>citationKey(link.url)));
            const used=sources.filter(article=>written.has(citationKey(article.url))).map(article=>article.url);
            const existing=vault.getAbstractFileByPath(path);
            check();
            let note: TFile;
            if (existing instanceof TFile) {await vault.modify(existing,markdown);note = existing;}
            else note = await vault.create(path,markdown);
            try {if (!testWriting) await vault.process(log,current=>this.newsletter.applyStatuses(current,sources,{used,discard:result.discard},day));}
            catch {throw new Error(t('newsletterStatusFailed',{path}));}
            try {await this.app.workspace.getLeaf(false).openFile(note);}
            catch {new Notice(t('newsletterCreated',{path}));}
            return note;
        } catch (caught) {
            if (['RP_ARTICLE_MINIMUM','RP_TOO_FEW_SOURCES'].includes(errorOf(caught).code || '')) await saveSourceDraft(errorOf(caught).message);
            throw caught;
        } finally {if (this.aiController === controller) this.aiController = null;}
    }

    onunload() {
        this.disposed = true;
        this.aiController?.abort();
        this.crawlController?.abort();
        this.runDialog?.cancel();
        this.auth?.abort();
    }
};

class TextMachineRun extends Modal {
    plugin: TextMachine;
    folderPath: string;
    closed = false;
    working = false;
    controller: AbortController | null = null;
    finished: Promise<void> = Promise.resolve();
    error = '';
    result = '';
    statusEl?: HTMLElement;
    logEl?: HTMLElement;
    outputEl?: HTMLElement;
    modelEl?: HTMLElement;
    modelText = '';
    aiText = '';
    progressEvents: [message: string, stream: boolean, reset: boolean, model?: string][] = [];
    notePath = '';
    clockEl?: HTMLElement;
    startedAt: number | null = null;
    elapsed: number | null = null;
    clockTimer?: number;

    constructor(app: App, plugin: TextMachine, folderPath: string, readonly testWriting=false) {
        super(app);
        this.containerEl.addClass('text-machine-run-container');
        this.plugin = plugin;
        this.folderPath = folderPath;
    }

    onOpen() {
        this.modalEl.setAttribute('aria-modal','false');
        this.titleEl.setText(this.plugin.newsletters.find(profile=>profile.id===this.plugin.settings.activeNewsletter)!.name);
        if (this.working) this.render();
        else void this.advance();
    }

    onClose() {
        this.closed = true;
        if (!this.working) {
            this.stopClock();
            if (this.plugin.runDialog===this) this.plugin.runDialog = null;
        }
    }

    cancel() {
        this.controller?.abort();
        this.plugin.auth?.abort();
        this.plugin.aiController?.abort();
        this.plugin.crawlController?.abort();
        this.stopClock();
        this.close();
    }

    async perform(action: Action, resume = true) {
        const p = this.plugin;
        if (p.busy || this.closed) return;
        p.busy = true;
        this.working = true;
        this.controller = new AbortController();
        let finish!: ()=>void;
        this.finished = new Promise(resolve=>{finish=resolve;});
        this.aiText = '';
        this.progressEvents = [];
        this.modelText = '';
        this.outputEl = undefined;
        this.error = '';
        let success = false;
        try { this.render(); await action(); success = true; }
        catch (caught) {
            const error = errorOf(caught);
            if (error.code === 'AUTH_REQUIRED') p.authorizationRequired = true;
            this.error = error.message;
        } finally {
            this.stopClock();
            p.busy = false;
            this.working = false;
            this.controller = null;
            if (this.closed && p.runDialog===this) p.runDialog=null;
            finish();
            if (!this.closed) {
                if (success && resume) await this.advance();
                else this.render();
            } else if (this.result || this.error || this.notePath) new Notice(this.error || (this.notePath ? t('newsletterCreated',{path:this.notePath}) : this.result), 10000);
        }
    }

    async advance() {
        const p = this.plugin;
        if (this.closed || p.disposed) return;
        this.render();
        const existing=p.currentEdition;
        if (this.testWriting || existing) {
            await this.perform(async()=>{
                this.startClock();
                const progress: Progress=(message,stream,reset,model)=>this.showProgress(message,stream,reset,model);
                const note=this.testWriting ? await p.writeNewsletter(progress,true) : await p.reviseNewsletter(existing!,progress);
                this.notePath=note?.path || '';
                if (note) this.result=this.testWriting ? t('testWritingComplete') : t('newsletterRevisionSaved');
            },false);
            return;
        }
        if (!p.dataReady || (!p.isConnected && !p.settings.includeFeeds.trim() && !(p.account?.email && p.settings.labelId))) return;
        if (p.isConnected && !p.settings.labelId) {
            if (!p.loaded) await this.perform(() => p.refreshLabels(), false);
            return;
        }
        await this.perform(async () => {
            const progress: Progress = (message,stream,reset,model) => this.showProgress(message,stream,reset,model);
            this.startClock();
            const collected = await p.importUnread(progress,this.controller!.signal);
            if (p.disposed || this.controller!.signal.aborted) return;
            const note = await p.writeNewsletter(progress,false,true);
            this.result = collected;
            this.notePath = note?.path || '';
        }, false);
    }

    startClock() {
        this.stopClock();
        this.elapsed=0;
        this.startedAt=performance.now();
        this.updateClock();
        this.clockTimer=window.setInterval(()=>this.updateClock(),1000);
    }

    updateClock() {
        if (this.startedAt!==null) this.elapsed=performance.now()-this.startedAt;
        const seconds=Math.floor((this.elapsed || 0)/1000);
        const parts=[Math.floor(seconds/60)%60,seconds%60];
        if (seconds>=3600) parts.unshift(Math.floor(seconds/3600));
        this.clockEl?.setText(t('elapsedTime',{time:parts.map(part=>String(part).padStart(2,'0')).join(':')}));
        if (this.clockEl) this.clockEl.hidden=false;
    }

    stopClock() {
        if (this.clockTimer!==undefined) window.clearInterval(this.clockTimer);
        this.clockTimer=undefined;
        if (this.startedAt!==null) this.updateClock();
        this.startedAt=null;
    }

    showProgress(message: string, stream = false, reset = false, model?: string) {
        this.progressEvents.push([message,stream,reset,model]);
        this.displayProgress(message,stream,reset,model);
    }

    displayProgress(message: string, stream = false, reset = false, model?: string) {
        if (this.closed || !this.logEl) return;
        if (model) {
            this.modelText = t('aiTextModel',{model});
            if (this.modelEl) {this.modelEl.setText(this.modelText);this.modelEl.hidden=false;}
            return;
        }
        const follow = this.logEl.scrollHeight-this.logEl.scrollTop-this.logEl.clientHeight <= 1;
        if (stream) {
            if (reset) this.aiText='';
            this.aiText += message;
            const preview = this.plugin.newsletter.preview(this.aiText);
            if (preview) {
                this.outputEl ||= this.logEl.createEl('pre',{cls:'text-machine-live-output'});
                this.outputEl.setText(preview);
            }
        } else {
            if (message===t('newsletterRewriting')) { this.aiText=''; this.outputEl=undefined; }
            this.statusEl?.setText(message);
            this.logEl.createEl('p',{text:message});
        }
        if (follow) this.logEl.scrollTop = this.logEl.scrollHeight;
    }

    render() {
        const p = this.plugin, el = this.contentEl;
        el.addClass('text-machine-run');
        el.empty();
        this.modelEl = el.createEl('p',{cls:'text-machine-run-model',text:this.modelText});
        this.modelEl.hidden = !this.modelText;
        this.clockEl=el.createEl('p',{cls:'setting-item-description',attr:{role:'timer','aria-live':'off'}});
        this.clockEl.hidden=true;
        if (this.elapsed!==null) this.updateClock();
        if (this.error) {
            const message=this.error;
            el.createDiv({attr:{role:'alert'}}).createEl('textarea',{text:message,cls:'text-machine-run-error',
                attr:{readonly:'',rows:'4','aria-label':t('generationError')}});
            new Setting(el).addButton(button=>button.setButtonText(t('copyError')).onClick(async()=>{
                try {await navigator.clipboard.writeText(message);button.setButtonText(t('copied'));}
                catch {new Notice(t('copyErrorFailed'));}
            }));
        }
        if (this.working) {
            const activity = el.createDiv('text-machine-activity');
            const spinner = activity.createSpan({cls:'text-machine-spinner',attr:{'aria-hidden':'true'}});
            setIcon(spinner,'loader-circle');
            this.statusEl = activity.createSpan({text:p.currentEdition && !this.testWriting ? t('newsletterRewriting') : this.testWriting ? t('newsletterWriting') : p.isConnected && p.settings.labelId ? t('readingUnread') : p.settings.includeFeeds.trim() ? t('readingFeeds') : t('finishInBrowser'),attr:{role:'status'}});
            this.logEl = el.createDiv({cls:'text-machine-run-log',attr:{role:'log','aria-label':t('activityLog'),'aria-live':'off',tabindex:'0'}});
            this.aiText='';
            this.outputEl=undefined;
            for (const event of this.progressEvents) this.displayProgress(...event);
            new Setting(el).addButton(button=>button.setButtonText(t('cancel')).onClick(()=>this.cancel()));
            return;
        }
        if (this.result) {
            el.createEl('p', {text:this.result, attr:{role:'status'}});
            if (this.notePath) el.createEl('p',{text:t('newsletterCreated',{path:this.notePath}),attr:{role:'status'}});
            return;
        }
        if (this.testWriting || p.currentEdition) {
            new Setting(el).addButton(button=>button.setButtonText(t('retry')).setCta().onClick(()=>this.advance()));
            return;
        }
        if (!p.isConnected && !p.settings.includeFeeds.trim() && p.dataReady) {
            el.createEl('p', {text:t('connectToRun')});
            new Setting(el).setName(t('emailAddress')).addText(text => {
                text.inputEl.type = 'email';
                text.inputEl.setAttribute('aria-label', t('emailAddress'));
                text.setValue(p.email).setPlaceholder(t('emailPlaceholder')).onChange(value => {p.email = value;});
            }).addButton(button => button.setButtonText(t('connectGmail')).setCta().setDisabled(!p.oauth)
                .onClick(() => this.perform(() => p.connect())));
            if (p.configurationError) el.createEl('p', {text:p.configurationError, attr:{role:'alert'}});
            return;
        }
        if (!p.dataReady) {
            el.createEl('p', {text:t('createFolderFirst')});
            new Setting(el).addButton(button => button.setButtonText(t('createFolder')).setCta().onClick(() => {
                new FolderPicker(this.app, this.folderPath, async folder => {
                    await p.ensureData(folder);
                    p.settings.outputFolder = folder;
                    p.updateFolderIcon();
                    await p.saveData(p.settings);
                    void this.advance();
                }).open();
            }));
            return;
        }
        if (p.isConnected && !p.settings.labelId) {
            new Setting(el).setName(t('gmailLabel')).setDesc(t('gmailLabelRequired')).addDropdown(dropdown => {
                dropdown.selectEl.setAttribute('aria-label', t('gmailLabel'));
                dropdown.addOption('',t('chooseLabel'));
                dropdown.addOption('__disconnect__',t('noGmailLabel'));
                for (const label of p.labels) dropdown.addOption(label.id,label.name);
                dropdown.onChange(id => this.perform(async () => {
                    if (id==='__disconnect__') {await p.disconnect();return;}
                    if (!p.labels.some((label: Label) => label.id === id)) throw new Error(t('unknownLabel'));
                    p.settings.labelId = id;
                    await p.saveData(p.settings);
                }));
            }).addButton(button => button.setButtonText(t('refresh')).onClick(() => this.perform(() => p.refreshLabels(), false)));
            return;
        }
        new Setting(el).addButton(button => button.setButtonText(t('retry')).setCta().onClick(() => this.advance()));
    }
}

class FolderPicker extends SharedFolderPicker {
    constructor(app: App, startPath: string, choose: (folder: string) => Promise<void>, moving = false) {
        const initial=app.vault.getAbstractFileByPath(startPath);
        super(app,initial instanceof TFolder?initial.path:'',async(name,parent)=>{
            if(name===null){await choose(parent);return;}
            if(!validFolderName(name))throw new Error(t('invalidFolderName'));
            const folder=parent?app.vault.getAbstractFileByPath(parent):app.vault.getRoot();
            if(!(folder instanceof TFolder))throw new Error(t('parentMoved'));
            const destination=(parent?parent+'/':'')+name;
            if(app.vault.getAbstractFileByPath(destination))throw new Error(t('folderNameExists'));
            await choose(destination);
        },{defaultName:'TextMachine',allowCreate:!moving,canUse:folder=>moving || (!folder.isRoot() && folder.children.length===0),description:moving?t('moveFolderDescription'):t('folderPickerDescription'),labels:{
            title:moving?t('moveFolder'):t('journalFolder'),current:t('currentFolder'),use:moving?t('moveHere'):t('chooseFolder'),createNew:t('createNewFolder'),openExisting:t('openExistingFolder'),
            browse:t('browse'),root:t('vaultRoot'),chooseLocation:t('chooseFolderLocation'),location:t('folderLocation'),name:t('newFolderName'),placeholder:'TextMachine',back:t('back'),create:t('createFolder'),cancel:t('cancel')
        }});
    }
}

class NewsletterCreator extends Modal {
    constructor(app: App, private plugin: TextMachine, private created: ()=>void) {super(app);}

    onOpen() {
        this.titleEl.setText(t('newNewsletter'));
        let name='';
        new Setting(this.contentEl).setName(t('newsletterName')).addText(text=>{
            text.inputEl.setAttribute('aria-label',t('newsletterName'));
            text.onChange(value=>{name=value;});
            text.inputEl.focus();
        });
        const error=this.contentEl.createDiv({attr:{role:'alert'}});
        new Setting(this.contentEl).addButton(button=>button.setButtonText(t('createNewsletter')).setCta().onClick(async()=>{
            button.setDisabled(true);
            try {
                await this.plugin.createNewsletter(name);
                this.close();
                this.created();
            } catch (caught) {error.setText(errorOf(caught).message);}
            finally {button.setDisabled(false);}
        }));
    }
}

class PromptEditor extends Modal {
    private newsletterId: string;
    constructor(app: App, private plugin: TextMachine, private prompt: PromptDefinition, private original: string) {
        super(app);
        this.newsletterId=plugin.settings.activeNewsletter;
    }

    onOpen() {
        this.modalEl.addClass('text-machine-prompt-editor');
        this.titleEl.setText(this.prompt.name);
        this.contentEl.createEl('p',{text:this.prompt.desc});
        this.contentEl.createEl('p',{cls:'setting-item-description',text:t('promptVariables',{variables:this.prompt.variables})});
        const input=this.contentEl.createEl('textarea',{cls:'text-machine-prompt-text',attr:{'aria-label':this.prompt.file==='newsletter.md' ? t('newsletterTemplateText') : t('promptText')}});
        input.value=this.original;
        const error=this.contentEl.createDiv({cls:'text-machine-prompt-error',attr:{role:'alert'}});
        let saving=false;
        const actions=new Setting(this.contentEl);
        const cancel=new ButtonComponent(actions.controlEl).setButtonText(t('cancel')).onClick(()=>this.close());
        const save=new ButtonComponent(actions.controlEl).setButtonText(t('savePrompt')).setCta().onClick(async()=>{
            if (saving) return;
            saving=true;
            error.empty();
            input.disabled=true;
            cancel.setDisabled(true);
            save.setDisabled(true);
            try {
                await this.plugin.savePrompt(this.prompt.file,input.value,this.original,this.newsletterId);
                this.close();
            } catch (caught) {error.setText(errorOf(caught).message);}
            finally {
                saving=false;
                input.disabled=false;
                cancel.setDisabled(false);
                save.setDisabled(false);
            }
        });
        input.focus();
    }

    onClose() {this.contentEl.empty();}
}

export class GmailSettings extends PluginSettingTab {
    override icon = 'text-machine';
    plugin: TextMachine;
    error = '';
    result = '';
    progress = '';
    aiError = '';
    aiLoading = false;
    aiDiscoveryStarted = false;
    aiDiscoveryComplete = false;
    clis: Record<'codex' | 'claudeCode',{path: string | null; models: Model[]; loaded: boolean}> = {
        codex:{path:null,models:[],loaded:false}, claudeCode:{path:null,models:[],loaded:false},
    };
    aiCustom = false;

    constructor(app: App, plugin: TextMachine) {
        super(app, plugin);
        this.plugin = plugin;
    }

    async run(message: string, action: Action) {
        const p = this.plugin;
        if (p.busy) return;
        p.busy = true;
        this.error = '';
        this.result = '';
        this.progress = message;
        this.redraw();
        try {
            const pending = action();
            this.redraw();
            await pending;
        } catch (caught) {
            const error = errorOf(caught);
            if (error.code === 'AUTH_REQUIRED') p.authorizationRequired = true;
            this.error = error.message;
        } finally {
            p.busy = false;
            if (!p.disposed) this.redraw();
        }
    }

    redraw() {
        if (requireApiVersion('1.13.0')) {
            this.update();
        } else this.renderLegacy();
    }

    // Obsidian before 1.13 renders the same definitions through this fallback.
    display() { this.redraw(); }

    renderLegacy() {
        const el=this.containerEl;
        el.empty();
        el.addClass('text-machine-settings');
        for (const item of this.getSettingDefinitions()) {
            if ('type' in item) {
                const section=new SettingGroup(el).setHeading(item.heading).addClass(item.cls);
                for (const row of item.items) this.renderRow(section.listEl,row);
            } else this.renderRow(el,item);
        }
    }

    renderRow(el: HTMLElement, row: SettingRow) {
        const setting=new Setting(el).setName(row.name);
        if (row.desc) setting.setDesc(row.desc);
        row.render?.(setting);
    }

    getSettingDefinitions(): (SettingRow | SettingsGroup)[] {
        const p=this.plugin;
        const connected=p.isConnected;
        const group=(heading: string): SettingsGroup=>({type:'group',heading,cls:'text-machine-section',items:[]});
        const account=group(t('accountHeading'));
        const source=group(t('sourceHeading'));
        const journal=group(p.dataReady ? t('journalFolder') : t('folderHeading'));
        const newsletterSettings=group(t('selectedNewsletterHeading',{name:p.newsletters.find(profile=>profile.id===p.settings.activeNewsletter)!.name}));
        newsletterSettings.cls='text-machine-newsletter';
        const newsletterSources: SettingRow[]=[];
        const items: (SettingRow | SettingsGroup)[] = [{name:'TextMachine',desc:t('intro'),searchable:false,render:setting=>{
            this.containerEl.addClass('text-machine-settings');
            setting.setHeading();
        }},account,p.renderAI(p,this)];
        if (connected) account.items.push({name:p.account!.email,desc:t('accountConnected'),render:setting=>{
            setting.addButton(button=>button.setButtonText(t('disconnect')).setDisabled(p.busy)
                .onClick(()=>this.run(t('disconnecting'),()=>p.disconnect())));
        }});
        else {
            account.items.push({name:t('emailAddress'),desc:t('browserSignIn'),render:setting=>{
                setting.addText(text=>{
                    text.inputEl.type='email';
                    text.inputEl.autocomplete='email';
                    text.inputEl.id='text-machine-email';
                    text.inputEl.setAttribute('aria-label',t('emailAddress'));
                    text.setPlaceholder(t('emailPlaceholder')).setValue(p.email).setDisabled(p.busy).onChange(value=>{p.email=value;});
                    text.inputEl.addEventListener('keydown',event=>{
                        if (event.key==='Enter' && p.oauth) void this.run(t('connecting'),()=>p.connect());
                    });
                });
                setting.nameEl.empty();
                setting.nameEl.createEl('label',{text:t('emailAddress'),attr:{for:'text-machine-email'}});
            }});
            account.items.push({name:t('connectGmail'),render:setting=>{
                setting.addButton(button=>button.setButtonText(t('connectGmail')).setCta().setDisabled(p.busy || !p.oauth)
                    .onClick(()=>this.run(t('connecting'),()=>p.connect())));
            }});
        }
        account.items.push({name:t('readOnly'),searchable:false});
        if (p.configurationError) account.items.push({name:p.configurationError,searchable:false});
        if (p.busy) items.push({name:this.progress,searchable:false,render:setting=>{
            setting.settingEl.addClass('text-machine-feedback');
            setting.settingEl.setAttribute('role','status');
            if (p.auth) setting.setDesc(t('finishInBrowser')).addButton(button=>button.setButtonText(t('cancel')).onClick(()=>p.auth?.abort()));
        }});
        if (this.error) items.push({name:this.error,searchable:false,render:setting=>{
            setting.settingEl.addClass('text-machine-feedback','text-machine-error');
            setting.settingEl.setAttribute('role','alert');
        }});
        const editions=group(t('newslettersHeading'));
        editions.items.push({name:'',searchable:false,render:setting=>{
            setting.settingEl.addClass('text-machine-newsletter-picker');
            setting.addDropdown(dropdown=>{
                dropdown.selectEl.setAttribute('aria-label',t('activeNewsletter'));
                for (const profile of p.newsletters) dropdown.addOption(profile.id,profile.name);
                dropdown.setValue(p.settings.activeNewsletter).setDisabled(p.busy || !!p.aiController || !!p.runDialog).onChange(async id=>{
                    try {await p.selectNewsletter(id);this.error='';this.result='';}
                    catch (caught) {this.error=errorOf(caught).message;}
                    this.redraw();
                });
            }).addButton(button=>button.setButtonText(t('newNewsletter')).setDisabled(p.busy || !!p.aiController || !!p.runDialog).onClick(()=>{
                new NewsletterCreator(this.app,p,()=>{this.error='';this.result='';this.redraw();}).open();
            }));
        }});
        items.push({name:editions.heading,desc:t('newsletterChoiceDescription'),render:setting=>{setting.setHeading();}},...editions.items);
        if (!connected) source.items.push({name:t('connectForLabels'),searchable:false});
        source.items.push({name:t('gmailLabel'),desc:t('labelDescription'),render:setting=>{
            setting.addDropdown(dropdown=>{
                dropdown.selectEl.id='text-machine-label';
                dropdown.selectEl.setAttribute('aria-label',t('gmailLabel'));
                dropdown.addOption('',t('chooseLabel'));
                dropdown.addOption('__disconnect__',t('noGmailLabel'));
                for (const label of p.labels) dropdown.addOption(label.id,label.name);
                dropdown.setValue(p.settings.labelId).setDisabled(!connected || p.busy)
                    .onChange(id=>this.run(id==='__disconnect__' ? t('disconnecting') : t('savingLabel'),async()=>{
                        if (id==='__disconnect__') {await p.disconnect();return;}
                        if (id && !p.labels.some(label=>label.id===id)) throw new Error(t('unknownLabel'));
                        p.settings.labelId=id;
                        await p.saveData(p.settings);
                    }));
            });
            setting.nameEl.empty();
            setting.nameEl.createEl('label',{text:t('gmailLabel'),attr:{for:'text-machine-label'}});
        }});
        source.items.push({name:t('refresh'),desc:t('newLabelHint'),render:setting=>{
            setting.addButton(button=>button.setButtonText(t('refresh')).setDisabled(!connected || p.busy)
                .onClick(()=>this.run(t('loadingLabels'),()=>p.refreshLabels())));
            if (connected && !p.loaded && !p.busy) void this.run(t('loadingLabels'),()=>p.refreshLabels());
        }});
        if (p.loaded && !p.busy && !p.labels.length && !this.error) source.items.push({name:t('noLabels'),searchable:false});
        if (p.settings.labelId) {
            const selected=p.labels.find(label=>label.id===p.settings.labelId);
            source.items.push({name:t('savedSource'),desc:selected?.name || t('loading'),render:setting=>{
                setting.addButton(button=>button.setButtonText(t('checkAccess')).setDisabled(!connected || p.busy)
                    .onClick(()=>this.run(t('checkingAccess'),async()=>{
                        const label=await p.client!.label(p.settings.labelId);
                        if (label.id!==p.settings.labelId) throw new Error(t('inconsistentResponse'));
                        this.result=t('labelAccessible',{name:label.name,count:label.messagesTotal ?? 0});
                    })));
            }});
        }
        journal.items.push({name:p.dataReady ? p.settings.outputFolder : t('chooseEmptyFolder'),render:setting=>{
            setting.addButton(button=>{
                if (!p.dataReady) button.setCta();
                button.setButtonText(p.dataReady ? t('moveFolder') : t('createFolder')).setDisabled(p.busy).onClick(()=>{
                    if (p.dataReady) {
                        const parent=p.settings.outputFolder.split('/').slice(0,-1).join('/');
                        new FolderPicker(this.app,parent,async destination=>{
                            try {await p.moveData(destination);}
                            finally {this.redraw();}
                        },true).open();
                        return;
                    }
                    new FolderPicker(this.app,p.settings.outputFolder,async folder=>{
                        const log=await p.ensureData(folder);
                        p.settings.outputFolder=folder;
                        p.updateFolderIcon();
                        await p.saveData(p.settings);
                        this.result=t('journalReady',{path:log.path});
                        this.error='';
                        this.redraw();
                    }).open();
                });
            });
        }});
        if (p.dataReady) {
            newsletterSources.push({name:t('excludedSources'),desc:t('excludedSourcesDescription'),render:setting=>{
                setting.addTextArea(text=>{
                    text.inputEl.setAttribute('aria-label',t('excludedSources'));
                    text.inputEl.rows=3;
                    text.setPlaceholder('example.com\nGoogle Alerts').setValue(p.settings.excludedSources).setDisabled(p.busy)
                        .onChange(async value=>{
                            p.settings.excludedSources=value;
                            try {await p.saveData(p.settings);} catch (caught) {new Notice(errorOf(caught).message);}
                        });
                });
            }});
            if (p.settings.debug) journal.items.push({name:t('dataFile'),render:setting=>{
                setting.addButton(button=>button.setButtonText(t('openLog')).setDisabled(p.busy || !p.dataReady)
                    .onClick(()=>this.run(t('openingLog'),async()=>{
                        const file=p.dataFile;
                        await this.app.vault.process(file,text=>{
                            try {return p.articles.withIds(text);} catch {return text;}
                        });
                        let text=await this.app.vault.read(file);
                        try {text=JSON.stringify(JSON.parse(text),null,2);} catch { /* Display malformed files as-is for inspection. */ }
                        const viewer=new Modal(this.app);
                        viewer.titleEl.setText('textmachine.json');
                        viewer.contentEl.createEl('pre',{cls:'text-machine-json',text});
                        viewer.open();
                    })));
            }});
            newsletterSources.push({name:t('blockedSites'),desc:t('blockedSitesDescription'),render:setting=>{
                if (p.settings.debug) setting.descEl.createEl('p',{text:t('blockedSitesEditHelp')});
                setting.addTextArea(text=>{
                    const path=p.blockedPath;
                    let original: string[] | null=null, saving=false;
                    const canEdit=()=>p.settings.debug && !p.busy && !p.crawlController && !p.aiController && !p.disposed;
                    const error=setting.descEl.createEl('p',{attr:{id:'text-machine-blocked-error',role:'alert'}});
                    error.hidden=true;
                    text.inputEl.setAttribute('aria-label',t('blockedSites'));
                    text.inputEl.setAttribute('aria-describedby','text-machine-blocked-error');
                    text.inputEl.readOnly=true;
                    text.inputEl.rows=3;
                    text.setPlaceholder(t('blockedSitesEmpty')).setValue(t('loading'));
                    void p.readBlocked().then((domains): void=>{
                        original=domains;
                        text.setValue(domains.join(', '));
                        text.inputEl.readOnly=!canEdit();
                    }).catch(caught=>{
                        text.setValue('').setPlaceholder('');
                        error.setText(errorOf(caught).message);error.hidden=false;
                    });
                    text.inputEl.addEventListener('blur',async()=>{
                        if (!original || saving || !canEdit() || p.blockedPath!==path) return;
                        saving=true;text.inputEl.readOnly=true;
                        error.hidden=true;text.inputEl.removeAttribute('aria-invalid');
                        try {
                            let domains: string[];
                            try {
                                domains=p.crawler.parseBlocked(JSON.stringify(text.getValue().split(/[,\n]/).map(value=>value.trim()).filter(Boolean)));
                                if (domains.some(domain=>!domain.includes('.'))) throw new Error();
                            } catch {throw new Error(t('blockedSitesInvalid'));}
                            if (JSON.stringify(domains)!==JSON.stringify(original)) {
                                const vault=this.app.vault, file=vault.getAbstractFileByPath(path);
                                if (file && !(file instanceof TFile)) throw new Error(t('invalidBlockedFile'));
                                const contents=JSON.stringify(domains,null,2)+'\n';
                                if (file) await vault.process(file,current=>{
                                    if (JSON.stringify(p.crawler.parseBlocked(current))!==JSON.stringify(original)) throw new Error(t('blockedSitesChanged'));
                                    return contents;
                                });
                                else {
                                    if (original.length) throw new Error(t('blockedSitesChanged'));
                                    await vault.create(path,contents);
                                }
                                original=domains;
                            }
                            text.setValue(domains.join(', '));
                        } catch (caught) {
                            error.setText(errorOf(caught).message);error.hidden=false;
                            text.inputEl.setAttribute('aria-invalid','true');
                        } finally {saving=false;text.inputEl.readOnly=!canEdit();}
                    });
                });
            }});
            if (p.settings.debug) newsletterSources.push({name:t('testBlockedSources'),desc:t('testBlockedSourcesDescription'),render:setting=>{
                setting.addButton(button=>button.setButtonText(t('testBlockedSources')).setDisabled(p.busy).onClick(()=>
                    this.run(t('testingBlockedSources'),async()=>{
                        const file=await p.testBlockedSources(message=>{this.progress=message;if (!p.disposed) this.redraw();});
                        this.result=t('blockedReportSaved',{path:file.path});
                        if (p.disposed) return;
                        const viewer=new Modal(this.app);
                        viewer.titleEl.setText(t('blockedReportTitle'));
                        viewer.contentEl.createEl('p',{text:file.path});
                        viewer.contentEl.createEl('pre',{cls:'text-machine-json',text:await this.app.vault.read(file)});
                        viewer.open();
                    })));
                if (p.crawlController) {
                    const activity=setting.descEl.createDiv({cls:'text-machine-activity',attr:{role:'status'}});
                    setIcon(activity.createSpan({cls:'text-machine-spinner',attr:{'aria-hidden':'true'}}),'loader-circle');
                    activity.createSpan({text:this.progress});
                    setting.addButton(button=>button.setButtonText(t('cancel')).onClick(()=>p.crawlController?.abort()));
                }
            }});
            if (p.settings.debug) journal.items.push({name:t('resetData'),desc:t('resetDataDescription'),render:setting=>{
                setting.addButton(button=>destructive(button).setButtonText(t('resetData')).setDisabled(p.busy).onClick(()=>{
                    if (!p.dataReady) {new Notice(t('createFolderFirst'));return;}
                    const file=p.dataFile;
                    const confirmation=new Modal(this.app);
                    confirmation.titleEl.setText(t('resetData'));
                    confirmation.contentEl.createEl('p',{text:t('resetDataConfirm',{path:file.path})});
                    new Setting(confirmation.contentEl)
                        .addButton(cancel=>cancel.setButtonText(t('cancel')).onClick(()=>confirmation.close()))
                        .addButton(confirm=>destructive(confirm).setButtonText(t('confirmReset')).onClick(()=>{
                            confirmation.close();
                            void this.run(t('resettingData'),async()=>{
                                await this.app.vault.modify(file,JSON.stringify({version:1,articles:[]},null,2)+'\n');
                                this.result=t('dataReset');
                            });
                        }));
                    confirmation.open();
                }));
            }});
        }
        if (this.result) journal.items.push({name:this.result,searchable:false,render:setting=>{
            setting.settingEl.addClass('text-machine-feedback');
            setting.settingEl.setAttribute('role','status');
        }});
        newsletterSettings.items.push({name:journal.heading,render:setting=>{setting.setHeading();}},...journal.items,
            {name:source.heading,render:setting=>{setting.setHeading();}},...source.items);
        items.push(newsletterSettings);
        newsletterSources.unshift({name:t('referenceSources'),desc:t('referenceSourcesDescription'),render:setting=>{
            setting.addTextArea(text=>{
                text.inputEl.setAttribute('aria-label',t('referenceSources'));
                text.inputEl.rows=3;
                text.setPlaceholder('theguardian.com\nlemonde.fr').setValue(p.settings.referenceSources).onChange(value=>{
                    p.settings.referenceSources=value.trim();
                    void p.saveData(p.settings).catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
                });
            });
        }});
        newsletterSettings.items.push({name:t('newsletterLanguage'),desc:t('newsletterLanguageDescription',{variable:'{{language}}'}),render:setting=>{
            setting.addText(text=>{
                text.inputEl.setAttribute('aria-label',t('newsletterLanguage'));
                text.setValue(p.settings.newsletterLanguage).setPlaceholder('français').onChange(value=>{
                    p.settings.newsletterLanguage=value.trim();
                    void p.saveData(p.settings).catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
                });
            });
        }});
        const articleCount: SettingRow={name:t('commentedArticles'),desc:t('commentedArticlesDescription',{variable:'{{commentedArticles}}'}),render:setting=>{
            setting.addText(text=>{
                text.inputEl.type='number';
                text.inputEl.min='2';
                text.inputEl.step='1';
                text.inputEl.setAttribute('aria-label',t('commentedArticles'));
                text.setValue(String(p.settings.commentedArticles)).onChange(()=>{
                    const value=text.inputEl.valueAsNumber;
                    const valid=Number.isSafeInteger(value) && value>=2;
                    text.inputEl.setAttribute('aria-invalid',String(!valid));
                    if (!valid) return;
                    p.settings.commentedArticles=value;
                    void p.saveData(p.settings).catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
                });
                text.inputEl.addEventListener('blur',()=>{
                    text.setValue(String(p.settings.commentedArticles));
                    text.inputEl.removeAttribute('aria-invalid');
                });
            });
        }};
        for (const [key,label,description,placeholder] of [
            ['includeFeeds',t('includeFeeds'),t('includeFeedsDescription'),'https://site.example/feed\nhttps://autre.example/rss'],
            ['authorFeeds',t('authorFeeds'),t('authorFeedsDescription',{variable:'{{AuthorFeed}}'}),'https://monblog.substack.com\nhttps://autreblog.example/feed'],
        ] as const) newsletterSources.push({name:label,desc:description,render:setting=>{
            setting.addTextArea(text=>{
                text.inputEl.setAttribute('aria-label',label);
                text.inputEl.rows=3;
                text.setValue(p.settings[key]).setPlaceholder(placeholder).onChange(value=>{
                    p.settings[key]=value.trim();
                    void p.saveData(p.settings).catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
                });
            });
        }});
        newsletterSettings.items.push({name:t('newsletterSourcesHeading'),render:setting=>{setting.setHeading();}},...newsletterSources);
        const promptDefinitions: PromptDefinition[] = [
            {file:'titres.md',name:t('promptTitles'),desc:t('promptTitlesDescription'),variables:'{{language}}, {{articles}}'},
            {file:'sélection.md',name:t('promptSelection'),desc:t('promptSelectionDescription'),variables:'{{language}}, {{commentedArticles}}, {{articles}}, {{now}}, {{previousNewsletters}}, {{AuthorFeed}}'},
            {file:'writer.md',name:t('promptWriter'),desc:t('promptWriterDescription'),variables:'{{language}}, {{commentedArticles}}, {{articles}}, {{previousNewsletters}}, {{AuthorFeed}}'},
            {file:'bref.md',name:t('promptBrief'),desc:t('promptBriefDescription'),variables:'{{language}}'},
            {file:'correction.md',name:t('promptCorrection'),desc:t('promptCorrectionDescription'),variables:'{{language}}, {{newsletter}}, {{paragraphs}}, {{required}}, {{preferred}}, {{articles}}, {{previousNewsletters}}'},
            {file:'rewriter.md',name:t('promptRewriter'),desc:t('promptRewriterDescription'),variables:'{{language}}, {{AuthorFeed}}'},
            {file:'publisher.md',name:t('promptPublisher'),desc:t('promptPublisherDescription'),variables:'{{language}}, {{article}}'},
            {file:'image.md',name:t('promptImage'),desc:t('promptImageDescription'),variables:'{{language}}'},
            {file:'newsletter.md',name:t('newsletterTemplate'),desc:t('newsletterTemplateDescription'),
                variables:'{{title}}, {{chapeau}}, {{paragraphs_before_image}}, {{image}}, {{paragraphs_after_image}} ; {{#editorial}}…{{/editorial}}, {{#brief}}…{{/brief}} ({{heading}}), {{#articles}}…{{/articles}} ({{title}}, {{url}}, {{source}}, {{source_url}})'},
        ];
        newsletterSettings.items.push({name:t('newsletterPromptsHeading'),desc:t('newsletterPromptsDescription'),render:setting=>{setting.setHeading();}},
            ...promptDefinitions.flatMap(prompt=>[{name:prompt.name,desc:prompt.desc,render:(setting: Setting)=>{
                if (prompt.file==='image.md') setting.addDropdown(dropdown=>{
                    dropdown.selectEl.setAttribute('aria-label',t('promptImage'));
                    dropdown.addOption('none',t('imageNone')).addOption('extracted',t('imageExtracted')).addOption('generated',t('imageGenerated'));
                    dropdown.setValue(p.settings.imageMode).setDisabled(p.busy).onChange(value=>{
                        p.settings.imageMode=readImageMode(value);
                        void p.saveData(p.settings).then(()=>{if (!p.disposed) this.redraw();})
                            .catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
                    });
                });
                setting.addButton(button=>button.setButtonText(t('editPrompt')).setDisabled(p.busy || (prompt.file==='image.md' && p.settings.imageMode!=='generated')).onClick(async()=>{
                    try {
                        const original=await p.readPrompt(prompt.file);
                        if (!p.disposed) new PromptEditor(this.app,p,prompt,original).open();
                    } catch (caught) {new Notice(errorOf(caught).message);}
                }));
            }},...(prompt.file==='writer.md' ? [articleCount] : [])]));
        items.push({name:t('debug'),render:setting=>{setting.setHeading();}});
        items.push({name:t('keepUnread'),desc:t('keepUnreadDescription'),render:setting=>{
            setting.addToggle(toggle=>toggle.setValue(p.settings.keepUnread).onChange(value=>{
                p.settings.keepUnread=value;
                void p.saveData(p.settings).catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
            }));
        }});
        items.push({name:t('testWritingMenu'),desc:t('testWritingMenuDescription'),render:setting=>{
            setting.addToggle(toggle=>toggle.setValue(p.settings.debug).onChange(value=>{
                p.settings.debug=value;
                void p.saveData(p.settings).then(()=>{if (!p.disposed) this.redraw();})
                    .catch(()=>{this.error=t('aiSaveFailed');this.redraw();});
            }));
        }});
        return items;
    }
}
