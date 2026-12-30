import originals from "../data/comparison_versions.json";
const ids=["bear85","bear70","bearVol70"];
const colors=["#7236c7","#a25815","#008da8"];
export const versions=[...originals,...originals.map((v,i)=>({
 ...v,id:ids[i],name:v.name+" · Bear",color:colors[i],params:{...v.params,bearShortOnly:true}
}))];
