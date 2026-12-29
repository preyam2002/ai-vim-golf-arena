// Digraphs for CTRL-K: two typed characters followed by the result (RFC 1345, as in Vim).
const TABLE =
  "NS !I¡~!¡Ct¢c|¢Pd£$$£Cu¤ox¤Ye¥Y-¥BB¦||¦SE§':¨Co©cO©-aª<<«NO¬-,¬--­Rg®'m¯" +
  "-=¯DG°~o°+-±2S²22²3S³33³''´MyµPI¶pp¶.M·~.·',¸1S¹11¹-oº>>»14¼12½34¾?I¿~?¿" +
  "A!ÀA`ÀA'ÁA>ÂA^ÂA?ÃA~ÃA:ÄA\"ÄAAÅA@ÅAEÆC,ÇE!ÈE`ÈE'ÉE>ÊE^ÊE:ËE\"ËI!ÌI`ÌI'ÍI>Î" +
  "I^ÎI:ÏI\"ÏD-ÐN?ÑN~ÑO!ÒO`ÒO'ÓO>ÔO^ÔO?ÕO~ÕO:Ö*X×/\\×O/ØU!ÙU`ÙU'ÚU>ÛU^ÛU:ÜY'Ý" +
  "THÞIpÞssßa!àa`àa'áa>âa^âa?ãa~ãa:äa\"äaaåa@åaeæc,çe!èe`èe'ée>êe^êe:ëe\"ëi!ì" +
  "i`ìi'íi>îi^îi:ïd-ðn?ñn~ño!òo`òo'óo>ôo^ôo?õo~õo:ö-:÷o/øu!ùu`ùu'úu>ûu^ûu:ü" +
  "y'ýthþy:ÿy\"ÿA-Āa-āA(Ăa(ăA;Ąa;ąC'Ćc'ćC>Ĉc>ĉC.Ċc.ċC<Čc<čD<Ďd<ďD/Đd/đE-Ēe-ē" +
  "E(Ĕe(ĕE.Ėe.ėE;Ęe;ęE<Ěe<ěG>Ĝg>ĝG(Ğg(ğG.Ġg.ġG,Ģg,ģH>Ĥh>ĥH/Ħh/ħI?Ĩi?ĩI-Īi-ī" +
  "I(Ĭi(ĭI;Įi;įI.İi.ıIJĲijĳJ>Ĵj>ĵK,Ķk,ķkkĸL'Ĺl'ĺL,Ļl,ļL<Ľl<ľL.Ŀl.ŀL/Łl/łN'Ń" +
  "n'ńN,Ņn,ņN<Ňn<ň'nŉNGŊngŋO-Ōo-ōO(Ŏo(ŏO\"Őo\"őOEŒoeœR'Ŕr'ŕR,Ŗr,ŗR<Řr<řS'Śs'ś" +
  "S>Ŝs>ŝS,Şs,şS<Šs<šT,Ţt,ţT<Ťt<ťT/Ŧt/ŧU?Ũu?ũU-Ūu-ūU(Ŭu(ŭU0Ůu0ůU\"Űu\"űU;Ųu;ų" +
  "W>Ŵw>ŵY>Ŷy>ŷY:ŸZ'Źz'źZ.Żz.żZ<Žz<žA%ΆE%ΈY%ΉI%ΊO%ΌU%ΎW%Ώi3ΐA*ΑB*ΒG*ΓD*ΔE*Ε" +
  "Z*ΖY*ΗH*ΘI*ΙK*ΚL*ΛM*ΜN*ΝC*ΞO*ΟP*ΠR*ΡS*ΣT*ΤU*ΥF*ΦX*ΧQ*ΨW*ΩJ*ΪV*Ϋa%άe%έy%ή" +
  "i%ίu3ΰa*αb*βg*γd*δe*εz*ζy*ηh*θi*ιk*κl*λm*μn*νc*ξo*οp*πr*ρ*sςs*σt*τu*υf*φ" +
  "x*χq*ψw*ωj*ϊv*ϋo%όu%ύw%ώ'GϘ,GϙT3Ϛt3ϛM3Ϝm3ϝK3Ϟk3ϟP3Ϡp3ϡ'%ϴj3ϵ-1‐-N–-M—-3―" +
  "!2‖=2‗'6‘'9’.9‚9'‛\"6“\"9”:9„9\"‟/-†/=‡oo•..‥,.…%0‰1'′2'″3'‴4'⁗1\"‵2\"‶3\"‷Ca‸" +
  "<1‹>1›:X※'-‾/f⁄0S⁰4S⁴5S⁵6S⁶7S⁷8S⁸9S⁹+S⁺-S⁻=S⁼(S⁽)S⁾nSⁿ0s₀1s₁2s₂3s₃4s₄5s₅" +
  "6s₆7s₇8s₈9s₉+s₊-s₋=s₌(s₍)s₎Li₤Pt₧W=₩=e€Eu€=R₽=P₽oC℃co℅oF℉N0№PO℗Rx℞SM℠TM™" +
  "OmΩAOÅ13⅓23⅔15⅕25⅖35⅗45⅘16⅙56⅚18⅛38⅜58⅝78⅞1RⅠ2RⅡ3RⅢ4RⅣ5RⅤ6RⅥ7RⅦ8RⅧ9RⅨaRⅩ" +
  "bRⅪcRⅫ1rⅰ2rⅱ3rⅲ4rⅳ5rⅴ6rⅵ7rⅶ8rⅷ9rⅸarⅹbrⅺcrⅻ<-←-!↑->→-v↓<>↔UD↕<=⇐=>⇒==⇔FA∀" +
  "dP∂TE∃/0∅DE∆NB∇(-∈-)∋*P∏+Z∑-2−-+∓*-∗Ob∘Sb∙RT√0(∝00∞-L∟-V∠PP∥AN∧OR∨(U∩)U∪" +
  "In∫DI∬Io∮.:∴:.∵:R∶::∷?1∼CG∾?-≃?=≅?2≈=?≌.=≐HI≓!=≠=3≡=<≤>=≥<*≪*>≫!<≮!>≯(C⊂" +
  ")C⊃(_⊆)_⊇0.⊙02⊚-T⊥.P⋅:3⋮.3⋯hh─HH━vv│VV┃3-┄3_┅3!┆3/┇4-┈4_┉4!┊4/┋dr┌dR┍Dr┎" +
  "DR┏dl┐dL┑Dl┒LD┓ur└uR┕Ur┖UR┗ul┘uL┙Ul┚UL┛vr├vR┝Vr┠VR┣vl┤vL┥Vl┨VL┫dh┬dH┯Dh┰" +
  "DH┳uh┴uH┷Uh┸UH┻vh┼vH┿Vh╂VH╋FD╱BD╲TB▀LB▄FB█lB▌RB▐.S░:S▒?S▓fS■OS□RO▢Rr▣RF▤" +
  "RY▥RH▦RZ▧RK▨RX▩sB▪SR▬Or▭UT▲uT△PR▶Tr▷Dt▼dT▽PL◀Tl◁Db◆Dw◇LZ◊0m○0o◎0M●0L◐0R◑" +
  "Sn◘Ic◙Fd◢Bd◣";

export const DIGRAPHS: Record<string, string> = Object.fromEntries(
  (TABLE.match(/[\s\S]{3}/g) ?? []).map((d) => [d.slice(0, 2), d[2]])
);
