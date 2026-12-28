const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {readEdition,correctionRequest,parseCorrection,applyCorrection,appendBrief}=require('../../plugin/revision');
require('../../plugin/i18n').setLocale('en');
const articles=[1,2,3].map(id=>({id,title:'Source '+id,url:'https://source'+id+'.example/story',content:'Cached article '+id,
    status:'',image:'https://source'+id+'.example/photo.jpg',imageCaption:'Original caption '+id}));
const paragraph=id=>'Manually edited passage from [Source '+id+']('+articles[id-1].url+').';
const original='# My title\n\n*My introduction.*\n\n'+paragraph(1)+'\n\n~~'+paragraph(2)+'~~\n\n[![Original caption 2]('+articles[1].image+')]('+articles[1].url+')\n\n### In brief\n\n* [Source 3]('+articles[2].url+') - [source3.example](https://source3.example/) ⊞\n\nMy footer.\n';
const response=(changes,extra={})=>JSON.stringify({changes,...extra});

test('revision identifies main paragraphs separately from images, brief rows and footer',()=>{
    const edition=readEdition(original,articles);
    assert.deepEqual(edition.paragraphs.map(({index,ids})=>({index,ids})),[{index:0,ids:[1]},{index:1,ids:[2]}]);
    assert.equal(edition.parts.join(''),original);
    assert.throws(()=>readEdition('# Heading only',articles),/could not be identified/);
});

test('a plain crossed-out chapeau is recognized without confusing a later bold article with the chapeau',()=>{
    for (const body of [paragraph(1),'**'+paragraph(1)+'**']) {
        const note='# Title\n\n~~A rejected plain chapeau.~~\n\n'+body+'\n\n'+paragraph(2);
        const edition=readEdition(note,articles);
        assert.equal(edition.chapeau,2);
        assert.equal(edition.chapeauStruck,true);
        assert.deepEqual(edition.paragraphs.map(paragraph=>paragraph.ids),[[1],[2]]);
    }
});

test('a missing chapeau does not turn a sourced opening into the chapeau even when that opening is bold',()=>{
    const edition=readEdition('# Title\n\n**'+paragraph(1)+'**\n\n'+paragraph(2),articles);
    assert.equal(edition.chapeau,-1);
    assert.deepEqual(edition.paragraphs.map(paragraph=>paragraph.ids),[[1],[2]]);
});

test('replacing a struck source preserves the untouched text, header and footer, with its cached image caption',()=>{
    const edition=readEdition(original,articles);
    const parsed=parseCorrection(response([{index:1,articleId:3,text:paragraph(3)}]),edition,articles,[1],[3],new Set([2]));
    const result=applyCorrection(edition,parsed.changes,articles,new Set([2]),'English',true);
    const revised=result.parts.join('');
    assert.ok(revised.startsWith('# My title\n\n*My introduction.*\n\n'+paragraph(1)));
    assert.ok(revised.endsWith('My footer.\n'));
    assert.ok(!revised.includes(articles[1].url));
    assert.ok(!revised.includes(articles[1].image));
    assert.ok(revised.includes('[![Original caption 3](<'+articles[2].image+'>)](<'+articles[2].url+'>)'));
    assert.ok(!revised.includes('* [Source 3]'));
    assert.deepEqual(result.main.map(article=>article.id),[1,3]);
});

test('correction schema confines annotated replacements to the affected slots',()=>{
    const edition=readEdition(original,articles);
    const prompt=fs.readFileSync(path.join(__dirname,'../../prompts/correction.md'),'utf8');
    const request=correctionRequest(prompt,original,edition,[articles[0],articles[2]],[1],[3],'French',[]);
    assert.deepEqual(request.schema.properties.changes.items.properties.index.enum,[1]);
    assert.deepEqual(request.schema.properties.changes.items.properties.articleId.enum,[1,3,null]);
    assert.equal(request.schema.properties.changes.minItems,1);
    assert.ok(request.input.includes(original));
    assert.ok(request.input.includes('Cached article 3'));
    assert.ok(!request.input.includes('{{'));
});

test('malformed, incomplete and unrelated corrections cannot replace the existing text',()=>{
    const edition=readEdition(original,articles);
    const cases=[response([]),response([{index:0,articleId:3,text:paragraph(3)}]),
        response([{index:1,articleId:2,text:paragraph(2)}]),response([{index:1,articleId:3,text:'No citation.'}]),
        response([{index:1,articleId:3,text:paragraph(3)+'\n\nAnother paragraph.'}]),
        response([{index:1,articleId:3,text:paragraph(3)},{index:1,articleId:3,text:paragraph(3)}])];
    for (const text of cases) assert.throws(()=>parseCorrection(text,edition,articles,[1],[3],new Set([2])),/correction does not preserve/);
    assert.throws(()=>parseCorrection(response([{index:1,articleId:3,text:paragraph(3)}]),edition,articles,[1],[3],new Set([2]),new Set([1])),/correction does not preserve/);
    assert.equal(edition.parts.join(''),original);
});

test('unannotated copyediting keeps each paragraph’s original sources',()=>{
    const edition=readEdition(original.replace(/~~/g,''),articles);
    const corrected=paragraph(1)+' A clearer ending.';
    assert.equal(parseCorrection(response([{index:0,articleId:1,text:corrected}]),edition,articles,[],[],new Set()).changes[0].text,corrected);
    assert.throws(()=>parseCorrection(response([{index:0,articleId:3,text:paragraph(3)}]),edition,articles,[],[],new Set()),/correction does not preserve/);
});

test('a brief-only exclusion removes only its line without requiring a new article',()=>{
    const edition=readEdition(original.replace(/~~/g,''),articles);
    const revised=applyCorrection(edition,[],articles,new Set([3]),'English',false).parts.join('');
    assert.ok(revised.includes(paragraph(1)) && revised.includes(paragraph(2)));
    assert.ok(!revised.includes(articles[2].url));
});

test('demoted sources can be appended to the brief without moving the final paragraph or footer',()=>{
    for (const footer of ['', '\n\nMy footer.']) {
        const note='# Title\n\n*Introduction.*\n\n'+paragraph(1)+'\n\n'+paragraph(2)+footer;
        const edition=readEdition(note,articles),parts=[...edition.parts];
        appendBrief(parts,[{...articles[2],category:'Practice'}],edition.paragraphs.at(-1).part);
        const revised=parts.join('');
        assert.ok(revised.indexOf(paragraph(2))<revised.indexOf('### In brief'));
        assert.ok(revised.includes('* [Source 3]('+articles[2].url+') - [source3.example]'));
        if (footer) assert.ok(revised.endsWith(footer));
    }
});

test('a struck title, wrapped italic introduction and partial lead retain the cited article',()=>{
    const note='# ~~Rejected title~~\n\n~~*Rejected introduction.*~~\n\n~~An anecdote already covered.~~ '+paragraph(1)+'\n\n'+paragraph(2);
    const edition=readEdition(note,articles);
    assert.equal(edition.titleStruck,true);assert.equal(edition.chapeauStruck,true);
    assert.deepEqual(edition.paragraphs.map(({ids})=>ids),[[1],[2]]);
    assert.equal(edition.paragraphs[0].struck.length,1);
    const prompt=fs.readFileSync(path.join(__dirname,'../../prompts/correction.md'),'utf8');
    const request=correctionRequest(prompt,note,edition,articles.slice(0,2),[0],[],'French',[]);
    assert.ok(request.input.includes('"rejected":["An anecdote already covered."]'));
    assert.ok(!request.input.includes('"titleStruck"'));
    assert.ok(request.input.includes('conserve exactement le reste et sa source'));
    const text='A different opening. '+paragraph(1);
    const parsed=parseCorrection(response([{index:0,articleId:1,text}]),edition,articles,[0],[],new Set());
    const revised=applyCorrection(edition,parsed.changes,articles,new Set(),'English',false).parts.join('');
    assert.ok(revised.includes(text));assert.ok(revised.endsWith(paragraph(2)));
    assert.ok(!revised.includes('An anecdote already covered.'));
});

test('a partial correction cannot reword the retained passage or merely remove strike markers',()=>{
    const edition=readEdition('# Title\n\n*Intro.*\n\n~~Unwanted anecdote.~~ '+paragraph(1)+'\n\n'+paragraph(2),articles);
    for (const text of ['An unrelated [Source]('+articles[0].url+').','Unwanted anecdote. '+paragraph(1)])
        assert.throws(()=>parseCorrection(response([{index:0,articleId:1,text}]),edition,articles,[0],[],new Set()),/correction does not preserve/);
});

test('a fully struck unlinked introduction may be removed without inventing a source',()=>{
    const note='# Title\n\n*Intro.*\n\n~~Filler introduction.~~\n\n'+paragraph(1)+'\n\n'+paragraph(2);
    const edition=readEdition(note,articles);
    const parsed=parseCorrection(response([{index:0,articleId:null,text:''}]),edition,articles,[0],[],new Set());
    const revised=applyCorrection(edition,parsed.changes,articles,new Set(),'English',false).parts.join('');
    assert.ok(!revised.includes('Filler introduction.'));
    assert.ok(revised.includes(paragraph(1)) && revised.includes(paragraph(2)));
    assert.throws(()=>parseCorrection(response([{index:1,articleId:null,text:''}]),edition,articles,[1],[],new Set()),/correction does not preserve/);
});

test('header-only annotations leave headers to the publisher and cannot change body paragraphs',()=>{
    const note='# ~~Rejected title~~\n\n~~*Rejected introduction.*~~\n\n'+paragraph(1)+'\n\n'+paragraph(2);
    const edition=readEdition(note,articles),prompt=fs.readFileSync(path.join(__dirname,'../../prompts/correction.md'),'utf8');
    const request=correctionRequest(prompt,note,edition,articles,[],[],'French',[]);
    assert.equal(request.schema.properties.changes.maxItems,0);
    assert.ok(!Object.hasOwn(request.schema.properties.changes.items.properties.index,'enum'));
    assert.equal(parseCorrection(response([]),edition,articles,[],[],new Set()).changes.length,0);
    for (const header of [{title:null,chapeau:null},{title:'Rejected title',chapeau:'A different introduction.'},{title:'A different title',chapeau:'Rejected introduction.'},
        {title:'~~A different title~~',chapeau:'Different.'},{title:'Different',chapeau:'~~Different introduction.~~'}])
        assert.throws(()=>parseCorrection(response([],header),edition,articles,[],[],new Set()),/correction does not preserve/);
    assert.throws(()=>parseCorrection(response([{index:0,articleId:1,text:paragraph(1)}]),edition,articles,[],[],new Set()),/correction does not preserve/);
});

test('a priority promoted from the brief leaves headers to the publisher and opens the narrative with its image',()=>{
    const edition=readEdition(original,articles);
    const changed=[{index:1,articleId:3,text:paragraph(3)}];
    assert.throws(()=>parseCorrection(response(changed,{title:'Unwanted header'}),edition,articles,[1],[3],new Set([2])),/correction does not preserve/);
    const parsed=parseCorrection(response(changed),edition,articles,[1],[3],new Set([2]));
    const revised=applyCorrection(edition,parsed.changes,articles,new Set([2]),'English',true,[articles[2]]);
    assert.deepEqual(revised.main.map(article=>article.id),[3,1]);
    const markdown=revised.parts.join('');
    assert.deepEqual(readEdition(markdown,articles).paragraphs.map(paragraph=>paragraph.ids),[[3],[1]]);
    assert.ok(markdown.indexOf(paragraph(3))<markdown.indexOf(articles[2].image));
    assert.ok(markdown.indexOf(articles[2].image)<markdown.indexOf(paragraph(1)));
    assert.ok(!markdown.includes('* [Source 3]'));
});

test('an existing priority paragraph moves with its own image while other passages remain intact',()=>{
    const image=id=>'[![Caption '+id+']('+articles[id-1].image+')]('+articles[id-1].url+')';
    const note='# Title\n\n*Introduction.*\n\n'+paragraph(1)+'\n\n'+image(1)+'\n\n'+paragraph(2)+'\n\n'+image(2)+'\n\nFooter.';
    const edition=readEdition(note,articles);
    const revised=applyCorrection(edition,[],articles,new Set(),'English',false,[articles[1]]).parts.join('');
    assert.ok(revised.includes(paragraph(2)+'\n\n'+image(2)+'\n\n'+paragraph(1)+'\n\n'+image(1)));
    assert.ok(revised.endsWith('Footer.'));
    assert.equal(revised.split(image(1)).length,2);assert.equal(revised.split(image(2)).length,2);
    const prompt=fs.readFileSync(path.join(__dirname,'../../prompts/correction.md'),'utf8');
    const request=correctionRequest(prompt,note,edition,articles,[],[2],'French',[]);
    assert.deepEqual(Object.keys(request.schema.properties),['changes']);
    assert.ok(request.system.includes('The first listed source is the lead topic'));
});
