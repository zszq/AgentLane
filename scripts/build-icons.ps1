$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$iconDir=Join-Path $PSScriptRoot '../extension/icons'
foreach($size in @(16,32,48,128)) {
    $bitmap=[System.Drawing.Bitmap]::new($size*4,$size*4)
    $g=[System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode=[System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.ScaleTransform(($size*4/128),($size*4/128))
    $background=[System.Drawing.Drawing2D.LinearGradientBrush]::new(
        [System.Drawing.PointF]::new(0,0),
        [System.Drawing.PointF]::new(128,128),
        [System.Drawing.ColorTranslator]::FromHtml('#E36D43'),
        [System.Drawing.ColorTranslator]::FromHtml('#CD522B')
    )
    $shape=[System.Drawing.Drawing2D.GraphicsPath]::new()
    $shape.AddArc(0,0,64,64,180,90);$shape.AddArc(64,0,64,64,270,90);$shape.AddArc(64,64,64,64,0,90);$shape.AddArc(0,64,64,64,90,90);$shape.CloseFigure()
    $g.FillPath($background,$shape)
    $ring=[System.Drawing.Drawing2D.GraphicsPath]::new()
    $ring.AddArc(2,2,60,60,180,90);$ring.AddArc(66,2,60,60,270,90);$ring.AddArc(66,66,60,60,0,90);$ring.AddArc(2,66,60,60,90,90);$ring.CloseFigure()
    $ringPen=[System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(41,255,255,255),4)
    $g.DrawPath($ringPen,$ring)
    $pen=[System.Drawing.Pen]::new([System.Drawing.Color]::White,11)
    $pen.StartCap=$pen.EndCap=[System.Drawing.Drawing2D.LineCap]::Round
    $pen.LineJoin=[System.Drawing.Drawing2D.LineJoin]::Round
    $g.DrawLine($pen,37,37,91,91);$g.DrawLines($pen,[System.Drawing.PointF[]]@([System.Drawing.PointF]::new(91,47),[System.Drawing.PointF]::new(91,91),[System.Drawing.PointF]::new(47,91)))
    $output=[System.Drawing.Bitmap]::new($size,$size)
    $scaled=[System.Drawing.Graphics]::FromImage($output)
    $scaled.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $scaled.DrawImage($bitmap,0,0,$size,$size)
    $output.Save((Join-Path $iconDir "icon$size.png"),[System.Drawing.Imaging.ImageFormat]::Png)
    $scaled.Dispose();$output.Dispose();$pen.Dispose();$ringPen.Dispose();$ring.Dispose();$shape.Dispose();$background.Dispose();$g.Dispose();$bitmap.Dispose()
}
