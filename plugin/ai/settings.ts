import {t} from '../i18n';
import {models, CODEX_MODEL, CLAUDE_CODE_MODEL} from './config';
import {SecretComponent} from 'obsidian';
import type TextMachine from '../main';
import type {GmailSettings} from '../main';
import {Action,Model,SettingRow,SettingsGroup,errorOf} from '../types';

interface LocalCLI {key: 'codex' | 'claudeCode'; id: string; label: string; find: ()=>Promise<string | null>; list: (path: string, signal: AbortSignal)=>Promise<Model[]>}

function renderAI(plugin: TextMachine, tab: GmailSettings): SettingsGroup {
    const redraw = () => { if (!plugin.disposed && tab.containerEl.isConnected) tab.redraw(); };
    const save = async (action: Action) => {
        try { await action(); tab.aiError = ''; }
        catch { tab.aiError = t('aiSaveFailed'); redraw(); }
    };
    const loadModels = async (clis: LocalCLI[]) => {
        const found = clis.filter(cli => tab.clis[cli.key].path);
        if (tab.aiLoading || !found.length || plugin.busy) return;
        tab.aiLoading = true;
        tab.aiError = '';
        redraw();
        const controller = plugin.aiController = new AbortController();
        const errors: string[] = [];
        await Promise.all(found.map(async cli => {
            const state = tab.clis[cli.key];
            try { state.models = await cli.list(state.path as string, controller.signal); state.loaded = true; }
            catch (error) { state.loaded = false; errors.push(errorOf(error).message); }
        }));
        tab.aiError = errors.join(' ');
        tab.aiLoading = false;
        if (plugin.aiController === controller) plugin.aiController = null;
        redraw();
    };
    const localCLIs: LocalCLI[] = [
        {key:'codex',id:CODEX_MODEL,label:'Codex',find:()=>plugin.codex.findCodex(),list:(path,signal)=>plugin.codex.listModels(path,signal)},
        {key:'claudeCode',id:CLAUDE_CODE_MODEL,label:'Claude Code',find:()=>plugin.cli['claude-code'].find(),list:(path,signal)=>plugin.cli['claude-code'].models(path,signal)},
    ];
    const discover = () => {
        if (tab.aiDiscoveryStarted) return;
        tab.aiDiscoveryStarted = true;
        void Promise.all(localCLIs.map(async cli => { tab.clis[cli.key].path = await cli.find().catch(() => null); })).then(() => {
            if (plugin.disposed) return;
            tab.aiDiscoveryComplete = true;
            redraw();
            void loadModels(localCLIs);
        });
    };
    const items: SettingRow[] = [];
    for (const [provider,label,url] of [
        ['anthropic',t('aiAnthropicKey'),'https://platform.claude.com/docs/en/get-api-key'],
        ['openai',t('aiOpenaiKey'),'https://platform.openai.com/api-keys'],
    ] as const) {
        items.push({name:label,desc:t('aiKeyDescription'),render:setting=>{
            setting.descEl.append(' ');
            setting.descEl.createEl('a', {text:t('aiGetKey'),href:url,attr:{target:'_blank',rel:'noopener noreferrer'}});
            setting.addComponent(el => {
                const showReference=(id: string | null) => {
                    // The native badge reveals the secret on click; keep only its reference.
                    el.querySelector('.setting-password')?.replaceWith(el.createSpan({text:id || ''}));
                };
                const id=plugin.settings[`${provider}SecretId`] || '';
                const component=new SecretComponent(plugin.app,el).setValue(id).onChange(value=>{
                    showReference(value);
                    return save(()=>plugin.setAISecret(provider,value));
                });
                showReference(id);
                return component;
            });
        }});
    }
    for (const [key,label,description,placeholder] of [
        ['localAIServer',t('aiLocalServer'),t('aiLocalServerDescription'),'http://localhost:11434'],
        ['localAIModel',t('aiLocalModel'),t('aiLocalModelDescription'),t('aiModelId')],
    ] as const) {
        items.push({name:label,desc:description,render:setting=>{setting.addText(text => {
            text.inputEl.setAttribute('aria-label',label);
            text.setValue(plugin.settings[key]).setPlaceholder(placeholder).onChange(value => save(async () => {
                plugin.settings[key] = value.trim();
                await plugin.saveData(plugin.settings);
            }));
        });}});
    }
    const choices: {value: string; label: string; disabled?: boolean}[] = [...models];
    for (const cli of localCLIs) {
        const state = tab.clis[cli.key], modelKey = `${cli.key}Model` as const, effortKey = `${cli.key}Effort` as const;
        const missing = tab.aiDiscoveryComplete && !state.path;
        if (state.path || plugin.settings.aiModel === cli.id) choices.push({value:cli.id,label:missing ? cli.label + ' (' + t('aiUnavailable') + ')' : cli.label,disabled:missing});
        if (!state.path) continue;
        const modelName = t('aiCliModel',{provider:cli.label}), effortName = t('aiCliEffort',{provider:cli.label});
        items.push({name:modelName,desc:tab.aiLoading ? t('aiLoadingModels',{provider:cli.label}) : t('aiCliDescription',{provider:cli.label}),render:setting=>{
            setting.addDropdown(dropdown => {
                dropdown.selectEl.setAttribute('aria-label',modelName);
                dropdown.addOption('',t('aiDefaultCliModel'));
                for (const model of state.models) dropdown.addOption(model.value,model.label);
                const selected = plugin.settings[modelKey];
                if (selected && !state.models.some(model => model.value === selected)) {
                    dropdown.addOption(selected,selected + (state.loaded && !tab.aiLoading ? ' (' + t('aiModelNotListed') + ')' : ''));
                }
                dropdown.setValue(selected).setDisabled(tab.aiLoading || plugin.busy).onChange(value => save(async () => {
                    plugin.settings[modelKey] = value;
                    const efforts=state.models.find(model=>model.value===value)?.efforts;
                    if (efforts?.length && !efforts.includes(plugin.settings[effortKey])) plugin.settings[effortKey]=efforts.includes('low') ? 'low' : efforts[0];
                    await plugin.saveData(plugin.settings);
                    redraw();
                }));
            }).addButton(button => button.setButtonText(t('aiReload')).setDisabled(tab.aiLoading || plugin.busy).onClick(() => loadModels([cli])));
        }});
        items.push({name:effortName,desc:t('aiCliEffortDescription',{provider:cli.label}),render:setting=>{
            setting.addDropdown(dropdown=>{
                dropdown.selectEl.setAttribute('aria-label',effortName);
                const labels: Record<string,string>={none:t('aiEffortNone'),minimal:t('aiEffortMinimal'),low:t('aiEffortLow'),medium:t('aiEffortMedium'),high:t('aiEffortHigh'),xhigh:t('aiEffortXhigh'),max:t('aiEffortMax'),ultra:t('aiEffortUltra')};
                const supported=state.models.find(model=>model.value===plugin.settings[modelKey])?.efforts;
                const efforts=supported || ['low','medium','high','xhigh','max'];
                for (const effort of efforts) dropdown.addOption(effort,labels[effort] || effort);
                const selected=plugin.settings[effortKey];
                if (!efforts.includes(selected)) {
                    dropdown.addOption(selected,(labels[selected] || selected)+(supported ? ' ('+t('aiUnavailable')+')' : ''));
                    if (supported) dropdown.selectEl.lastElementChild?.setAttribute('disabled','');
                }
                dropdown.setValue(selected).setDisabled(tab.aiLoading || plugin.busy).onChange(value=>save(async()=>{
                    plugin.settings[effortKey]=value;
                    await plugin.saveData(plugin.settings);
                }));
            });
        }});
    }
    const custom = tab.aiCustom || !choices.some(model => model.value === plugin.settings.aiModel);
    items.push({name:t('aiDefaultModel'),desc:t('aiPriorityDescription'),render:setting=>{
        setting.addDropdown(dropdown => {
            dropdown.selectEl.setAttribute('aria-label',t('aiDefaultModel'));
            for (const model of choices) {
                dropdown.addOption(model.value, model.label);
                if (model.disabled) dropdown.selectEl.lastElementChild?.setAttribute('disabled','');
            }
            dropdown.addOption('__custom__',t('aiCustomModel'));
            dropdown.setValue(custom ? '__custom__' : plugin.settings.aiModel).onChange(async value => {
                tab.aiCustom = value === '__custom__';
                if (!tab.aiCustom) await save(async () => {plugin.settings.aiModel = value; await plugin.saveData(plugin.settings);});
                redraw();
            });
        });
        discover();
    }});
    if (custom) items.push({name:t('aiModelId'),render:setting=>{setting.addText(text => {
        text.inputEl.setAttribute('aria-label',t('aiModelId'));
        text.setValue(plugin.settings.aiModel).onChange(value => save(async () => {
            plugin.settings.aiModel = value.trim() || models[0].value;
            await plugin.saveData(plugin.settings);
        }));
    });}});
    if (tab.aiError) items.push({name:tab.aiError,searchable:false,render:setting=>{setting.settingEl.setAttribute('role','alert');}});
    return {type:'group',heading:t('aiHeading'),cls:'text-machine-section',items};
}

export {renderAI};
