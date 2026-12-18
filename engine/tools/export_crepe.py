import sys,torch,torchcrepe,onnx,numpy as np,onnxruntime as ort
from pathlib import Path
out=Path(sys.argv[1]);torch.set_num_threads(1);torchcrepe.load.model('cpu','tiny');model=torchcrepe.infer.model
x=torch.randn(1,1024);torch.onnx.export(model,(x,),str(out),input_names=['audio'],output_names=['probabilities'],opset_version=17);onnx.checker.check_model(str(out));o=ort.SessionOptions();o.intra_op_num_threads=1;s=ort.InferenceSession(str(out),o,providers=['CPUExecutionProvider']);a=model(x).detach().numpy();b=s.run(None,{'audio':x.numpy()})[0];print('bytes',out.stat().st_size,'max error',np.max(abs(a-b)));np.testing.assert_allclose(a,b,atol=1e-5)
