const fs=require('node:fs'),p=require('node:path').dirname(require.resolve('lucide/package.json')),l=require('lucide')
const names='Folder FolderOpen ChevronDown ChevronLeft ChevronRight Plus Check CheckCheck CircleCheck Circle X Link Link2 Play Pause StepBack StepForward Volume2 VolumeX Maximize Minimize PenLine Pencil ArrowUpRight Square Circle Undo2 Trash2 Mic Square Send Clock MessageSquare MessageSquarePlus MessageCircle MessagesSquare SlidersHorizontal ListFilter Copy Download Upload CloudUpload MoreHorizontal Keyboard Reply Video Film Lock UserRound CheckCircle2 FileText ExternalLink LoaderCircle CornerDownRight RotateCcw Brackets BookOpen MousePointer2 Maximize2 ArrowUp RefreshCw CornerUpLeft Search Settings2 Scissors AtSign ChevronUp Expand Minus SquareDashed ImagePlus History'.split(' ')
let icons={}
for(let n of names){
 if (!l[n]){console.log('missing',n);continue}
 icons[n]=l[n].map(([tag,attr])=>'<'+tag+' '+Object.entries(attr).map(([k,v])=>k+'="'+v+'"').join(' ')+'/>').join('')
}
fs.writeFileSync('public/icons.js','/*\n'+fs.readFileSync(p+'/LICENSE','utf8')+'*/\nconst icons='+JSON.stringify(icons)+';\nexport const ico=(name,size=19)=>\x60<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${["Play","Pause","StepBack","StepForward"].includes(name)?"currentColor":"none"}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[name]||""}</svg>\x60;\n')
