# Erciyes PDF

## Pardus'a kurulum
    sudo apt install ./erciyes-pdf_1.0.0_amd64.deb
Kurulumdan sonra uygulama menüsünde "Erciyes PDF" görünür. PDF dosyasına sağ tık > "Birlikte aç" > Erciyes PDF ile varsayılan yapabilirsiniz.

## Windows için kurulum dosyası üretme (Windows bilgisayarda)
1. Node.js (LTS) kurun.
2. Bu klasörde:  npm install  ve sonra  npm run build:win
3. dist klasöründe "Erciyes PDF Setup 1.0.0.exe" oluşur.

## Pardus için yeniden derleme
    npm install
    npm run build:linux

## Geliştirme
    npm start

## GitHub ile otomatik derleme
1. GitHub'da yeni bir depo açın, bu klasördeki dosyaları (node_modules ve dist hariç) yükleyin.
2. Actions sekmesinde "Erciyes PDF derle" çalışır (Run workflow ile elle de başlatılır).
3. Bitince çalışmanın altındaki Artifacts bölümünden Windows .exe ve Pardus .deb dosyalarını indirin.
4. Sürüm sayfasında yayınlamak için v1.0.0 gibi bir etiket (tag) oluşturun.
