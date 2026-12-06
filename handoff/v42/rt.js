const R = require("./romanize.js");
// [devanagari, accepted spellings...]
const T = [
 ["दिल","dil"],["प्यार","pyaar","pyar"],["ज़िंदगी","zindagi"],["जिंदगी","jindagi","zindagi"],["मेरा","mera"],["तेरा","tera"],
 ["तुम","tum"],["हम","hum","ham"],["मैं","main"],["में","mein"],["हैं","hain"],["है","hai"],["नहीं","nahin","nahi"],
 ["करना","karna"],["समझना","samajhna"],["दिलबर","dilbar"],["मोहब्बत","mohabbat"],["सपना","sapna"],["कमरा","kamra"],
 ["हमको","humko","hamko"],["कहना","kehna","kahna"],["रहना","rehna","rahna"],["पहला","pehla","pahla"],["बचपन","bachpan"],
 ["सनम","sanam"],["अपना","apna"],["अंदर","andar"],["रंग","rang"],["संबंध","sambandh"],["जहाँ","jahaan","jahan"],
 ["हाँ","haan"],["यहाँ","yahaan","yahan"],["बातें","baatein"],["तुम्हें","tumhein"],["हमें","humein","hamein"],["लोगों","logon"],
 ["आँखों","aankhon"],["क्या","kya"],["ज्ञान","gyaan"],["स्वर","swar"],["इश्क़","ishq"],["दोस्त","dost"],["मस्त","mast"],
 ["मित्र","mitra"],["सत्य","satya"],["धड़कन","dhadkan"],["धड़कनें","dhadkanein"],["लड़की","ladki"],["बड़ा","bada"],["पढ़","padh"],
 ["आसमान","aasmaan","aasman"],["जान","jaan"],["जाना","jaana","jana"],["आना","aana","ana"],["दुनिया","duniya"],["ख़ुशी","khushi"],
 ["ग़म","gham"],["फ़िर","fir","phir"],["फिर","phir"],["रात","raat"],["बारिश","baarish","barish"],["चाँद","chaand","chand"],
 ["सितारे","sitaare","sitare"],["तेरे","tere"],["बिना","bina"],["साथ","saath"],["कभी","kabhi"],["आज","aaj"],["कल","kal"],
 ["यह","yeh"],["वो","woh"],["और","aur"],["मुझे","mujhe"],["तुझे","tujhe"],["कोई","koi"],["सब","sab"],["जब","jab"],["तब","tab"],
 ["अब","ab"],["दिन","din"],["ख़्वाब","khwaab","khwab"],["ज़रा","zara"],["सुन","sun"],["सुनो","suno"],["देखा","dekha"],["चलो","chalo"],
 ["गाना","gaana","gana"],["मौसम","mausam"],["हवा","hawa","hava"],["पानी","paani","pani"],["दर्द","dard"],["याद","yaad"],
 ["यादें","yaadein"],["वादा","vaada","waada","wada"],["इंतज़ार","intezaar","intazaar","intzaar"],["क़सम","qasam"],["बेक़रार","beqaraar","beqarar"],
 ["दीवाना","deewana","diwana","deevana"],["पागल","paagal","pagal"],["चलते","chalte"],["कहते","kehte","kahte"],["रहते","rehte","rahte"],
 ["समझ","samajh"],["उलझन","uljhan"],["जीना","jeena"],["मरना","marna"],["पल","pal"],["हर","har"],["लम्हा","lamha"],["तन्हा","tanha"],
 ["नज़र","nazar"],["रातें","raatein"],["बहनें","behnein","bahnein","bahanein"],["उलझनें","uljhanein"],["करें","karein"],["तुमसे","tumse"],["मुझसे","mujhse"],["उसको","usko"],["सपने","sapne"],["अपने","apne"],["करते","karte"],["समझते","samajhte"],["सुनता","sunta"],["पत्ते","patte"],["भरोसे","bharose"],["ऐसे","aise"],["दीवाने","deewane","deevane","diwane"],["जानते","jaante","jante"],["मोहब्बत","mohabbat"],["हमारा","hamara"],["तुम्हारा","tumhara"],["कहानी","kahani"],["ज़माना","zamana"],["सुहाना","suhana"],["पुराना","purana"],["बेवफ़ा","bewafa","bevafa"],["दीवानी","deewani","diwani","deevani"],["मोहब्बतें","mohabbatein"],["बहना","behna"],["पहचान","pehchaan","pehchan"],["सुबह","subah"],["महल","mahal"],["हमदम","humdum","hamdam"],["मित्रों","mitron"],["सितारों","sitaron"],["आँसू","aansu"],["रोशनी","roshni"],["तन्हाई","tanhai","tanhaai"],["बरसात","barsaat","barsat"],["रास्ता","raasta","rasta"],["रास्ते","raaste","raste"],["नज़रें","nazrein","nazarein"],["अगर","agar"],["मगर","magar"],["सफ़र","safar"],["हमसफ़र","humsafar","hamsafar"],
];
let ok = 0; const bad = [];
for (const [dev, ...acc] of T) { const got = R.romanizeWord(dev); if (acc.includes(got)) ok++; else bad.push(`${dev} -> ${got} (want ${acc.join("/")})`); }
console.log(`${ok}/${T.length} words match a common Hinglish spelling`);
console.log(bad.join("\n"));
console.log(R.romanizeLine("तुझे देखा तो ये जाना सनम"));
console.log(R.romanizeLine("Mere dil mein तेरी यादें।"));
